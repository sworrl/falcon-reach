// SPDX-License-Identifier: AGPL-3.0-only

use crate::config::{canonicalize_ip, GeoIpFallback, TrustedProxies};
use crate::geoip_db::{GeoIpDbConfig, GeoIpDbManager, GeoResolutionSource};
use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone)]
pub struct ResolvedGeo {
    pub country: String,
    pub region: String,
    pub city: String,
}

impl Default for ResolvedGeo {
    fn default() -> Self {
        Self {
            country: "??".to_string(),
            region: String::new(),
            city: String::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ClientIpExtraction {
    pub ip: String,
    pub peer_trusted: bool,
    pub had_forwarded_headers: bool,
}

#[derive(Debug, Clone)]
enum GeoCacheState {
    Hit(ResolvedGeo, GeoResolutionSource),
    Miss,
}

#[derive(Debug, Clone)]
struct GeoCacheEntry {
    state: GeoCacheState,
    fetched_at: Instant,
    generation: u64,
}

struct OutboundLimiter {
    tokens: f64,
    last: Instant,
}

#[derive(Clone)]
pub struct GeoResolver {
    client: reqwest::Client,
    db: Arc<GeoIpDbManager>,
    cache: Arc<Mutex<HashMap<String, GeoCacheEntry>>>,
    ipapi_limiter: Arc<Mutex<OutboundLimiter>>,
}

impl Default for GeoResolver {
    fn default() -> Self {
        Self::new(None).expect("GeoResolver without explicit mmdb never fails")
    }
}

impl GeoResolver {
    pub fn new(mmdb_path: Option<&Path>) -> Result<Self, String> {
        let fallback_dir = mmdb_path
            .and_then(|p| p.parent())
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| std::env::temp_dir().join("falcon-reach-geoip-default"));
        Self::from_db_config(GeoIpDbConfig {
            data_dir: fallback_dir,
            explicit_mmdb: mmdb_path.map(Path::to_path_buf),
            auto_update: false,
            update_hours: 168,
            mmdb_url: None,
            maxmind_license_key: None,
            maxmind_edition_id: "GeoLite2-City".to_string(),
            tor_list_enabled: true,
            tor_list_url: None,
            fallback_mode: "mmdb".to_string(),
        })
    }

    pub fn from_db_config(cfg: GeoIpDbConfig) -> Result<Self, String> {
        let db = Arc::new(GeoIpDbManager::new(cfg)?);
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Ok(Self {
            client,
            db,
            cache: Arc::new(Mutex::new(HashMap::new())),
            ipapi_limiter: Arc::new(Mutex::new(OutboundLimiter {
                tokens: 40.0,
                last: Instant::now(),
            })),
        })
    }

    pub fn db(&self) -> &Arc<GeoIpDbManager> {
        &self.db
    }

    pub fn lookup_mmdb(&self, ip: &str) -> Option<ResolvedGeo> {
        let parsed = canonicalize_ip(ip.parse::<IpAddr>().ok()?);
        self.db.lookup_mmdb(parsed)
    }

    async fn fetch_ip_api(&self, ip: &str) -> Option<ResolvedGeo> {
        #[derive(Deserialize)]
        struct IpApiResp {
            status: String,
            #[serde(rename = "countryCode")]
            country_code: Option<String>,
            region: Option<String>,
            #[serde(rename = "regionName")]
            region_name: Option<String>,
            city: Option<String>,
        }

        let url = format!(
            "http://ip-api.com/json/{ip}?fields=status,countryCode,region,regionName,city"
        );
        let resp = self.client.get(url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: IpApiResp = resp.json().await.ok()?;
        if body.status != "success" {
            return None;
        }
        let country = normalize_country(body.country_code.as_deref().unwrap_or(""));
        if country == "??" {
            return None;
        }
        let region_raw = body
            .region
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or(body.region_name.as_deref())
            .unwrap_or("");
        let region = if country == "US" {
            normalize_us_state(region_raw).unwrap_or_default()
        } else {
            truncate_chars(region_raw.trim(), 16).to_ascii_uppercase()
        };
        let city = truncate_chars(body.city.as_deref().unwrap_or("").trim(), 60);
        Some(ResolvedGeo {
            country,
            region,
            city,
        })
    }

    async fn fetch_secondary_providers(&self, ip: &str) -> Option<ResolvedGeo> {
        #[derive(Deserialize)]
        struct GeoJsResp {
            country_code: Option<String>,
            region: Option<String>,
            city: Option<String>,
        }
        if let Ok(resp) = self
            .client
            .get(format!("https://get.geojs.io/v1/ip/geo/{ip}.json"))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<GeoJsResp>().await {
                    let country = normalize_country(body.country_code.as_deref().unwrap_or(""));
                    if country != "??" {
                        let region_raw = body.region.as_deref().unwrap_or("");
                        let region = if country == "US" {
                            normalize_us_state(region_raw).unwrap_or_default()
                        } else {
                            truncate_chars(region_raw.trim(), 16).to_ascii_uppercase()
                        };
                        let city = truncate_chars(body.city.as_deref().unwrap_or("").trim(), 60);
                        return Some(ResolvedGeo {
                            country,
                            region,
                            city,
                        });
                    }
                }
            }
        }

        #[derive(Deserialize)]
        struct IpWhoResp {
            success: Option<bool>,
            country_code: Option<String>,
            region_code: Option<String>,
            region: Option<String>,
            city: Option<String>,
        }
        if let Ok(resp) = self
            .client
            .get(format!("https://ipwho.is/{ip}"))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(body) = resp.json::<IpWhoResp>().await {
                    if body.success.unwrap_or(false) {
                        let country = normalize_country(body.country_code.as_deref().unwrap_or(""));
                        if country != "??" {
                            let region_raw = body
                                .region_code
                                .as_deref()
                                .filter(|s| !s.trim().is_empty())
                                .or(body.region.as_deref())
                                .unwrap_or("");
                            let region = if country == "US" {
                                normalize_us_state(region_raw).unwrap_or_default()
                            } else {
                                truncate_chars(region_raw.trim(), 16).to_ascii_uppercase()
                            };
                            let city =
                                truncate_chars(body.city.as_deref().unwrap_or("").trim(), 60);
                            return Some(ResolvedGeo {
                                country,
                                region,
                                city,
                            });
                        }
                    }
                }
            }
        }
        None
    }

    pub async fn lookup_ip_api(&self, ip: &str) -> Option<ResolvedGeo> {
        self.lookup_external_chain(ip).await.ok().map(|(g, _)| g)
    }

    async fn lookup_external_chain(
        &self,
        ip: &str,
    ) -> Result<(ResolvedGeo, GeoResolutionSource), GeoResolutionSource> {
        let parsed = canonicalize_ip(ip.parse::<IpAddr>().map_err(|_| GeoResolutionSource::LookupMiss)?);
        if !is_public_ip(parsed) {
            return Err(GeoResolutionSource::PrivateIp);
        }
        let canon_str = parsed.to_string();
        let gen = self.db.generation();

        if let Ok(guard) = self.cache.lock() {
            if let Some(hit) = guard.get(&canon_str) {
                if hit.generation == gen {
                    match &hit.state {
                        GeoCacheState::Hit(geo, src) => {
                            if hit.fetched_at.elapsed() < Duration::from_secs(86_400) {
                                return Ok((geo.clone(), *src));
                            }
                        }
                        GeoCacheState::Miss => {
                            // Short negative cache (5 min) for explicit misses only
                            if hit.fetched_at.elapsed() < Duration::from_secs(300) {
                                return Err(GeoResolutionSource::LookupMiss);
                            }
                        }
                    }
                }
            }
        }

        let mut fetched: Option<(ResolvedGeo, GeoResolutionSource)> = None;
        let mut rate_limited = false;
        if self.take_ipapi_token() {
            if let Some(g) = self.fetch_ip_api(&canon_str).await {
                fetched = Some((g, GeoResolutionSource::IpApi));
            }
        } else {
            rate_limited = true;
        }

        if fetched.is_none() {
            if let Some(g) = self.fetch_secondary_providers(&canon_str).await {
                fetched = Some((g, GeoResolutionSource::Secondary));
            }
        }

        if let Some((geo, src)) = fetched {
            if let Ok(mut guard) = self.cache.lock() {
                if guard.len() > 20_000 {
                    guard.clear();
                }
                guard.insert(
                    canon_str,
                    GeoCacheEntry {
                        state: GeoCacheState::Hit(geo.clone(), src),
                        fetched_at: Instant::now(),
                        generation: gen,
                    },
                );
            }
            return Ok((geo, src));
        }

        if rate_limited {
            // Do not negatively cache when rate-limited
            return Err(GeoResolutionSource::RateLimited);
        }

        if let Ok(mut guard) = self.cache.lock() {
            if guard.len() > 20_000 {
                guard.clear();
            }
            guard.insert(
                canon_str,
                GeoCacheEntry {
                    state: GeoCacheState::Miss,
                    fetched_at: Instant::now(),
                    generation: gen,
                },
            );
        }
        Err(GeoResolutionSource::LookupMiss)
    }

    pub async fn resolve_missing(
        &self,
        ip: &str,
        mode: GeoIpFallback,
        cur: ResolvedGeo,
    ) -> ResolvedGeo {
        self.resolve_with_source(ip, mode, cur, true, false).await.0
    }

    pub async fn resolve_with_source(
        &self,
        ip: &str,
        mode: GeoIpFallback,
        mut cur: ResolvedGeo,
        peer_trusted: bool,
        had_forwarded_headers: bool,
    ) -> (ResolvedGeo, GeoResolutionSource) {
        let edge_had_country = cur.country != "??";
        if is_special_network_code(&cur.country) {
            return (cur, GeoResolutionSource::Edge);
        }

        let Ok(raw_parsed) = ip.parse::<IpAddr>() else {
            let reason = if !peer_trusted && had_forwarded_headers {
                GeoResolutionSource::UntrustedProxy
            } else {
                GeoResolutionSource::LookupMiss
            };
            return (cur, reason);
        };
        let parsed = canonicalize_ip(raw_parsed);

        if !edge_had_country && self.db.is_tor_exit(parsed) {
            cur.country = "T1".to_string();
            cur.region.clear();
            cur.city.clear();
            return (cur, GeoResolutionSource::TorList);
        }

        if !needs_geo_lookup(&cur) {
            return (cur, GeoResolutionSource::Edge);
        }

        if !is_public_ip(parsed) {
            let reason = if edge_had_country {
                GeoResolutionSource::Edge
            } else if is_private_or_local_ip(parsed) {
                if !peer_trusted && had_forwarded_headers {
                    GeoResolutionSource::UntrustedProxy
                } else {
                    GeoResolutionSource::PrivateIp
                }
            } else {
                GeoResolutionSource::LookupMiss
            };
            return (cur, reason);
        }

        let mut source = if edge_had_country {
            GeoResolutionSource::Edge
        } else {
            GeoResolutionSource::LookupMiss
        };

        if let Some(mmdb_geo) = self.db.lookup_mmdb(parsed) {
            let before_cc = cur.country.clone();
            merge_geo(&mut cur, mmdb_geo);
            if before_cc == "??" && cur.country != "??" {
                source = GeoResolutionSource::Mmdb;
            }
        }

        if !needs_geo_lookup(&cur) {
            return (cur, source);
        }

        if matches!(mode, GeoIpFallback::Auto | GeoIpFallback::IpApi) {
            match self.lookup_external_chain(&parsed.to_string()).await {
                Ok((ext_geo, ext_src)) => {
                    let before_cc = cur.country.clone();
                    merge_geo(&mut cur, ext_geo);
                    if before_cc == "??" && cur.country != "??" {
                        source = ext_src;
                    }
                }
                Err(err_reason) => {
                    if cur.country == "??" {
                        source = err_reason;
                    }
                }
            }
        }

        (cur, source)
    }

    fn take_ipapi_token(&self) -> bool {
        let Ok(mut lim) = self.ipapi_limiter.lock() else {
            return false;
        };
        let now = Instant::now();
        let elapsed = now.duration_since(lim.last).as_secs_f64();
        lim.tokens = (lim.tokens + elapsed * (40.0 / 60.0)).min(40.0);
        lim.last = now;
        if lim.tokens >= 1.0 {
            lim.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

fn needs_geo_lookup(geo: &ResolvedGeo) -> bool {
    geo.country == "??" || (geo.country == "US" && geo.region.is_empty())
}

fn merge_geo(dst: &mut ResolvedGeo, src: ResolvedGeo) {
    if dst.country == "??" && src.country != "??" {
        dst.country = src.country;
    }
    if dst.region.is_empty() && !src.region.is_empty() {
        dst.region = src.region;
    }
    if dst.city.is_empty() && !src.city.is_empty() {
        dst.city = src.city;
    }
}

pub fn is_special_network_code(code: &str) -> bool {
    matches!(code, "T1" | "A1" | "A2" | "O1")
}

fn strip_ip_port(raw: &str) -> &str {
    let mut s = raw.trim().trim_matches('"').trim_matches('\'');
    if let Some(rest) = s.strip_prefix('[') {
        if let Some((inside, _)) = rest.split_once(']') {
            return inside;
        }
    }
    if s.matches(':').count() == 1 && !s.contains("::") {
        if let Some((host, _)) = s.split_once(':') {
            s = host;
        }
    }
    s
}

fn parse_forwarded_header(raw: &str, trusted_proxies: &TrustedProxies) -> Option<IpAddr> {
    let mut candidates = Vec::new();
    for entry in raw.split(',') {
        for part in entry.split(';') {
            let kv = part.trim();
            if let Some(val) = kv.strip_prefix("for=").or_else(|| kv.strip_prefix("FOR=")) {
                let cleaned = strip_ip_port(val);
                if let Ok(ip) = cleaned.parse::<IpAddr>() {
                    candidates.push(canonicalize_ip(ip));
                }
            }
        }
    }
    pick_best_client_ip(&candidates, trusted_proxies)
}

fn pick_best_client_ip(candidates: &[IpAddr], trusted_proxies: &TrustedProxies) -> Option<IpAddr> {
    for &ip in candidates.iter().rev() {
        if !trusted_proxies.contains(&ip) && is_public_ip(ip) {
            return Some(ip);
        }
    }
    for &ip in candidates.iter().rev() {
        if !trusted_proxies.contains(&ip) {
            return Some(ip);
        }
    }
    for &ip in candidates {
        if is_public_ip(ip) {
            return Some(ip);
        }
    }
    candidates.first().copied()
}

pub fn extract_client_ip_detailed(
    headers: &HeaderMap,
    peer_ip: Option<IpAddr>,
    trusted_proxies: &TrustedProxies,
) -> ClientIpExtraction {
    let canon_peer = peer_ip.map(canonicalize_ip);
    let peer_trusted = canon_peer.map(|ip| trusted_proxies.contains(&ip)).unwrap_or(true);
    let has_fwd = [
        "cf-connecting-ip",
        "true-client-ip",
        "fastly-client-ip",
        "fly-client-ip",
        "x-real-ip",
        "x-forwarded-for",
        "forwarded",
    ]
    .iter()
    .any(|h| header_str(headers, h).is_some());

    if peer_trusted {
        for single_hdr in [
            "cf-connecting-ip",
            "true-client-ip",
            "fastly-client-ip",
            "fly-client-ip",
            "x-real-ip",
        ] {
            if let Some(v) = header_str(headers, single_hdr) {
                if let Ok(parsed) = strip_ip_port(v).parse::<IpAddr>() {
                    return ClientIpExtraction {
                        ip: canonicalize_ip(parsed).to_string(),
                        peer_trusted,
                        had_forwarded_headers: has_fwd,
                    };
                }
            }
        }
        if let Some(v) = header_str(headers, "x-forwarded-for") {
            let parsed_list: Vec<IpAddr> = v
                .split(',')
                .filter_map(|p| strip_ip_port(p).parse::<IpAddr>().ok())
                .map(canonicalize_ip)
                .collect();
            if let Some(chosen) = pick_best_client_ip(&parsed_list, trusted_proxies) {
                return ClientIpExtraction {
                    ip: chosen.to_string(),
                    peer_trusted,
                    had_forwarded_headers: has_fwd,
                };
            }
        }
        if let Some(v) = header_str(headers, "forwarded") {
            if let Some(chosen) = parse_forwarded_header(v, trusted_proxies) {
                return ClientIpExtraction {
                    ip: chosen.to_string(),
                    peer_trusted,
                    had_forwarded_headers: has_fwd,
                };
            }
        }
    }

    ClientIpExtraction {
        ip: canon_peer
            .map(|ip| ip.to_string())
            .unwrap_or_else(|| "unknown".to_string()),
        peer_trusted,
        had_forwarded_headers: has_fwd,
    }
}

pub fn extract_client_ip(
    headers: &HeaderMap,
    peer_ip: Option<IpAddr>,
    trusted_proxies: &TrustedProxies,
) -> String {
    extract_client_ip_detailed(headers, peer_ip, trusted_proxies).ip
}

pub fn extract_edge_geo(headers: &HeaderMap) -> ResolvedGeo {
    let country_raw = first_header(
        headers,
        &[
            "x-falcon-country",
            "cf-ipcountry",
            "cloudfront-viewer-country",
            "fastly-geo-country",
            "x-vercel-ip-country",
            "x-appengine-country",
            "x-geo-country",
            "x-country-code",
            "geoip-country-code",
        ],
    )
    .unwrap_or("");
    let country = normalize_country(country_raw);

    let region_raw = first_header(
        headers,
        &[
            "x-falcon-region",
            "cf-region-code",
            "cf-region",
            "cloudfront-viewer-country-region",
            "x-vercel-ip-country-region",
            "x-appengine-region",
            "x-geo-region",
            "x-region-code",
            "geoip-region-code",
        ],
    )
    .unwrap_or("");
    let region = if country == "US" {
        normalize_us_state(region_raw).unwrap_or_default()
    } else if is_special_network_code(&country) || country == "??" {
        String::new()
    } else {
        truncate_chars(region_raw.trim(), 16).to_ascii_uppercase()
    };

    let city_raw = first_header(
        headers,
        &[
            "x-falcon-city",
            "cf-ipcity",
            "cloudfront-viewer-city",
            "x-vercel-ip-city",
            "x-appengine-city",
            "x-geo-city",
        ],
    )
    .unwrap_or("");
    let city = truncate_chars(city_raw.trim(), 60);

    ResolvedGeo {
        country,
        region,
        city,
    }
}

pub fn hash_visitor_uid(salt: &str, ip: &str) -> String {
    let mut mac =
        HmacSha256::new_from_slice(salt.as_bytes()).expect("HMAC accepts any key length");
    mac.update(ip.as_bytes());
    let digest = mac.finalize().into_bytes();
    hex::encode(&digest[..8])
}

pub fn normalize_country(raw: &str) -> String {
    let clean = raw.trim().to_ascii_uppercase();
    if clean.len() == 2 && clean.bytes().all(|b| b.is_ascii_alphanumeric()) {
        if clean == "XX" {
            return "??".to_string();
        }
        return clean;
    }
    "??".to_string()
}

pub fn normalize_us_state(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let upper = trimmed.to_ascii_uppercase();
    let stripped = upper.strip_prefix("US-").unwrap_or(&upper);
    if stripped.len() == 2 && is_valid_us_state_code(stripped) {
        return Some(stripped.to_string());
    }
    match trimmed.to_ascii_lowercase().as_str() {
        "alabama" => Some("AL"),
        "alaska" => Some("AK"),
        "arizona" => Some("AZ"),
        "arkansas" => Some("AR"),
        "california" => Some("CA"),
        "colorado" => Some("CO"),
        "connecticut" => Some("CT"),
        "delaware" => Some("DE"),
        "district of columbia" | "washington dc" | "washington, d.c." | "washington d.c." => {
            Some("DC")
        }
        "florida" => Some("FL"),
        "georgia" => Some("GA"),
        "hawaii" => Some("HI"),
        "idaho" => Some("ID"),
        "illinois" => Some("IL"),
        "indiana" => Some("IN"),
        "iowa" => Some("IA"),
        "kansas" => Some("KS"),
        "kentucky" => Some("KY"),
        "louisiana" => Some("LA"),
        "maine" => Some("ME"),
        "maryland" => Some("MD"),
        "massachusetts" => Some("MA"),
        "michigan" => Some("MI"),
        "minnesota" => Some("MN"),
        "mississippi" => Some("MS"),
        "missouri" => Some("MO"),
        "montana" => Some("MT"),
        "nebraska" => Some("NE"),
        "nevada" => Some("NV"),
        "new hampshire" => Some("NH"),
        "new jersey" => Some("NJ"),
        "new mexico" => Some("NM"),
        "new york" => Some("NY"),
        "north carolina" => Some("NC"),
        "north dakota" => Some("ND"),
        "ohio" => Some("OH"),
        "oklahoma" => Some("OK"),
        "oregon" => Some("OR"),
        "pennsylvania" => Some("PA"),
        "rhode island" => Some("RI"),
        "south carolina" => Some("SC"),
        "south dakota" => Some("SD"),
        "tennessee" => Some("TN"),
        "texas" => Some("TX"),
        "utah" => Some("UT"),
        "vermont" => Some("VT"),
        "virginia" => Some("VA"),
        "washington" => Some("WA"),
        "west virginia" => Some("WV"),
        "wisconsin" => Some("WI"),
        "wyoming" => Some("WY"),
        "puerto rico" => Some("PR"),
        "guam" => Some("GU"),
        "us virgin islands" | "u.s. virgin islands" | "united states virgin islands" => Some("VI"),
        "american samoa" => Some("AS"),
        "northern mariana islands" => Some("MP"),
        _ => None,
    }
    .map(str::to_string)
}

fn is_valid_us_state_code(code: &str) -> bool {
    matches!(
        code,
        "AL" | "AK"
            | "AZ"
            | "AR"
            | "CA"
            | "CO"
            | "CT"
            | "DE"
            | "DC"
            | "FL"
            | "GA"
            | "HI"
            | "ID"
            | "IL"
            | "IN"
            | "IA"
            | "KS"
            | "KY"
            | "LA"
            | "ME"
            | "MD"
            | "MA"
            | "MI"
            | "MN"
            | "MS"
            | "MO"
            | "MT"
            | "NE"
            | "NV"
            | "NH"
            | "NJ"
            | "NM"
            | "NY"
            | "NC"
            | "ND"
            | "OH"
            | "OK"
            | "OR"
            | "PA"
            | "RI"
            | "SC"
            | "SD"
            | "TN"
            | "TX"
            | "UT"
            | "VT"
            | "VA"
            | "WA"
            | "WV"
            | "WI"
            | "WY"
            | "PR"
            | "GU"
            | "VI"
            | "AS"
            | "MP"
    )
}

pub fn is_bot_or_prefetch(headers: &HeaderMap) -> bool {
    if let Some(purpose) =
        header_str(headers, "sec-purpose").or_else(|| header_str(headers, "purpose"))
    {
        if purpose.to_ascii_lowercase().contains("prefetch") {
            return true;
        }
    }
    let ua = header_str(headers, "user-agent")
        .unwrap_or("")
        .to_ascii_lowercase();
    if ua.is_empty() {
        return false;
    }
    const BOT_MARKERS: &[&str] = &[
        "googlebot",
        "bingbot",
        "slurp",
        "duckduckbot",
        "baiduspider",
        "yandexbot",
        "semrushbot",
        "ahrefsbot",
        "mj12bot",
        "dotbot",
        "bytespider",
        "gptbot",
        "claudebot",
        "applebot",
        "facebookexternalhit",
        "twitterbot",
        "headlesschrome",
        "lighthouse",
        "curl/",
        "wget/",
        "python-requests",
        "python-urllib",
        "httpx",
        "aiohttp",
        "go-http-client",
        "axios/",
        "node-fetch",
        "undici",
        "libwww-perl",
        "okhttp",
        "uptimerobot",
        "pingdom",
        "statuscake",
        "hetrixtools",
        "better uptime",
        "kuma",
        "datadog",
        "newrelic",
        "site24x7",
        "censys",
        "shodan",
        "zgrab",
        "masscan",
        "nuclei",
        "nikto",
        "sqlmap",
        "amazonbot",
        "petalbot",
        "oai-searchbot",
        "perplexitybot",
        "anthropic-ai",
        "meta-externalagent",
        "bingpreview",
        "linkedinbot",
        "whatsapp",
        "telegrambot",
        "discordbot",
        "slackbot",
        "scrapy",
        "playwright",
        "puppeteer",
        "selenium",
    ];
    BOT_MARKERS.iter().any(|m| ua.contains(m))
}

pub fn is_private_or_local_ip(ip: IpAddr) -> bool {
    match canonicalize_ip(ip) {
        IpAddr::V4(v4) => {
            if v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_unspecified()
            {
                return true;
            }
            let o = v4.octets();
            // RFC 6598 CGNAT 100.64.0.0/10
            o[0] == 100 && (o[1] & 0b1100_0000) == 64
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
        }
    }
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    let canon = canonicalize_ip(ip);
    if is_private_or_local_ip(canon) {
        return false;
    }
    match canon {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            // RFC 5737 TEST-NET-1, TEST-NET-2, TEST-NET-3
            !((o[0] == 192 && o[1] == 0 && o[2] == 2)
                || (o[0] == 198 && o[1] == 51 && o[2] == 100)
                || (o[0] == 203 && o[1] == 0 && o[2] == 113))
        }
        IpAddr::V6(v6) => {
            let seg = v6.segments();
            // RFC 3849 documentation prefix 2001:db8::/32
            !(seg[0] == 0x2001 && seg[1] == 0x0db8)
        }
    }
}

fn first_header<'a>(headers: &'a HeaderMap, names: &[&str]) -> Option<&'a str> {
    for name in names {
        if let Some(v) = header_str(headers, name) {
            return Some(v);
        }
    }
    None
}

fn header_str<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    headers
        .get(key)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}
