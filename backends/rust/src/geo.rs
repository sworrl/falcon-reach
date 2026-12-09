// SPDX-License-Identifier: AGPL-3.0-only

use crate::config::GeoIpFallback;
use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use std::collections::{HashMap, HashSet};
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
enum GeoCacheState {
    Hit(ResolvedGeo),
    Miss,
}

#[derive(Debug, Clone)]
struct GeoCacheEntry {
    state: GeoCacheState,
    fetched_at: Instant,
}

struct OutboundLimiter {
    tokens: f64,
    last: Instant,
}

#[derive(Deserialize)]
struct MmdbCountryBlock {
    iso_code: Option<String>,
}

#[derive(Deserialize)]
struct MmdbSubdivision {
    iso_code: Option<String>,
    names: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
struct MmdbCityBlock {
    names: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
struct MmdbRecord {
    country: Option<MmdbCountryBlock>,
    registered_country: Option<MmdbCountryBlock>,
    subdivisions: Option<Vec<MmdbSubdivision>>,
    city: Option<MmdbCityBlock>,
}

#[derive(Clone)]
pub struct GeoResolver {
    client: reqwest::Client,
    mmdb: Option<Arc<maxminddb::Reader<Vec<u8>>>>,
    cache: Arc<Mutex<HashMap<String, GeoCacheEntry>>>,
    ipapi_limiter: Arc<Mutex<OutboundLimiter>>,
}

impl Default for GeoResolver {
    fn default() -> Self {
        Self::new(None).expect("GeoResolver without mmdb never fails")
    }
}

impl GeoResolver {
    pub fn new(mmdb_path: Option<&Path>) -> Result<Self, String> {
        let mmdb = match mmdb_path {
            Some(path) => {
                let reader = maxminddb::Reader::open_readfile(path)
                    .map_err(|e| format!("failed to open MMDB {}: {e}", path.display()))?;
                Some(Arc::new(reader))
            }
            None => None,
        };

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Ok(Self {
            client,
            mmdb,
            cache: Arc::new(Mutex::new(HashMap::new())),
            ipapi_limiter: Arc::new(Mutex::new(OutboundLimiter {
                tokens: 40.0,
                last: Instant::now(),
            })),
        })
    }

    pub fn lookup_mmdb(&self, ip: &str) -> Option<ResolvedGeo> {
        let reader = self.mmdb.as_ref()?;
        let parsed: IpAddr = ip.parse().ok()?;
        if !is_public_ip(parsed) {
            return None;
        }
        let rec: MmdbRecord = reader.lookup(parsed).ok()?;
        let raw_cc = rec
            .country
            .as_ref()
            .and_then(|c| c.iso_code.as_deref())
            .or_else(|| {
                rec.registered_country
                    .as_ref()
                    .and_then(|c| c.iso_code.as_deref())
            })?;
        let country = normalize_country(raw_cc);
        if country == "??" {
            return None;
        }

        let sub = rec.subdivisions.as_ref().and_then(|s| s.first());
        let raw_region = sub
            .and_then(|s| s.iso_code.as_deref())
            .or_else(|| {
                sub.and_then(|s| s.names.as_ref())
                    .and_then(|m| m.get("en").map(String::as_str))
            })
            .unwrap_or("");
        let region = if country == "US" {
            normalize_us_state(raw_region).unwrap_or_default()
        } else {
            truncate_chars(raw_region.trim(), 16).to_ascii_uppercase()
        };

        let city = rec
            .city
            .as_ref()
            .and_then(|c| c.names.as_ref())
            .and_then(|m| m.get("en"))
            .map(|s| truncate_chars(s.trim(), 60))
            .unwrap_or_default();

        Some(ResolvedGeo {
            country,
            region,
            city,
        })
    }

    pub async fn lookup_ip_api(&self, ip: &str) -> Option<ResolvedGeo> {
        let parsed: IpAddr = ip.parse().ok()?;
        if !is_public_ip(parsed) {
            return None;
        }

        {
            let guard = self.cache.lock().ok()?;
            if let Some(hit) = guard.get(ip) {
                match &hit.state {
                    GeoCacheState::Hit(geo) => {
                        if hit.fetched_at.elapsed() < Duration::from_secs(86_400) {
                            return Some(geo.clone());
                        }
                    }
                    GeoCacheState::Miss => {
                        if hit.fetched_at.elapsed() < Duration::from_secs(3_600) {
                            return None;
                        }
                    }
                }
            }
        }

        if !self.take_ipapi_token() {
            return None;
        }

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
        let fetched = async {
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
        .await;

        if let Ok(mut guard) = self.cache.lock() {
            if guard.len() > 20_000 {
                guard.clear();
            }
            let state = match &fetched {
                Some(geo) => GeoCacheState::Hit(geo.clone()),
                None => GeoCacheState::Miss,
            };
            guard.insert(
                ip.to_string(),
                GeoCacheEntry {
                    state,
                    fetched_at: Instant::now(),
                },
            );
        }

        fetched
    }

    pub async fn resolve_missing(
        &self,
        ip: &str,
        mode: GeoIpFallback,
        mut cur: ResolvedGeo,
    ) -> ResolvedGeo {
        if is_special_network_code(&cur.country) {
            return cur;
        }
        if !needs_geo_lookup(&cur) {
            return cur;
        }
        let Ok(parsed) = ip.parse::<IpAddr>() else {
            return cur;
        };
        if !is_public_ip(parsed) {
            return cur;
        }

        if let Some(mmdb_geo) = self.lookup_mmdb(ip) {
            merge_geo(&mut cur, mmdb_geo);
        }

        if !needs_geo_lookup(&cur) {
            return cur;
        }

        if matches!(mode, GeoIpFallback::Auto | GeoIpFallback::IpApi) {
            if let Some(api_geo) = self.lookup_ip_api(ip).await {
                merge_geo(&mut cur, api_geo);
            }
        }

        cur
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

pub fn extract_client_ip(
    headers: &HeaderMap,
    peer_ip: Option<IpAddr>,
    trusted_proxies: &HashSet<IpAddr>,
) -> String {
    let peer_is_trusted = peer_ip.map(|ip| trusted_proxies.contains(&ip)).unwrap_or(true);
    if peer_is_trusted {
        if let Some(v) = header_str(headers, "cf-connecting-ip") {
            if let Ok(parsed) = v.parse::<IpAddr>() {
                return parsed.to_string();
            }
        }
        if let Some(v) = header_str(headers, "x-real-ip") {
            if let Ok(parsed) = v.parse::<IpAddr>() {
                return parsed.to_string();
            }
        }
        if let Some(v) = header_str(headers, "x-forwarded-for") {
            if let Some(first) = v.split(',').next().map(str::trim) {
                if let Ok(parsed) = first.parse::<IpAddr>() {
                    return parsed.to_string();
                }
            }
        }
    }
    peer_ip
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "unknown".to_string())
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
    ];
    BOT_MARKERS.iter().any(|m| ua.contains(m))
}

pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_unspecified()
            {
                return false;
            }
            let o = v4.octets();
            // RFC 6598 CGNAT 100.64.0.0/10
            if o[0] == 100 && (o[1] & 0b1100_0000) == 64 {
                return false;
            }
            // RFC 5737 TEST-NET-1, TEST-NET-2, TEST-NET-3
            if (o[0] == 192 && o[1] == 0 && o[2] == 2)
                || (o[0] == 198 && o[1] == 51 && o[2] == 100)
                || (o[0] == 203 && o[1] == 0 && o[2] == 113)
            {
                return false;
            }
            true
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
            {
                return false;
            }
            let seg = v6.segments();
            // RFC 3849 documentation prefix 2001:db8::/32
            if seg[0] == 0x2001 && seg[1] == 0x0db8 {
                return false;
            }
            true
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

fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}
