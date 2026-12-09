// SPDX-License-Identifier: AGPL-3.0-only

use axum::http::HeaderMap;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::Sha256;
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone)]
pub struct ResolvedGeo {
    pub country: String,
    pub region: String,
    pub city: String,
}

#[derive(Debug, Clone)]
struct GeoCacheEntry {
    geo: ResolvedGeo,
    fetched_at: Instant,
}

#[derive(Clone)]
pub struct GeoResolver {
    client: reqwest::Client,
    cache: Arc<Mutex<HashMap<String, GeoCacheEntry>>>,
}

impl Default for GeoResolver {
    fn default() -> Self {
        Self::new()
    }
}

impl GeoResolver {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            client,
            cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn lookup_ip_api(&self, ip: &str) -> Option<ResolvedGeo> {
        let parsed: IpAddr = ip.parse().ok()?;
        if !is_public_ip(parsed) {
            return None;
        }

        {
            let guard = self.cache.lock().ok()?;
            if let Some(hit) = guard.get(ip) {
                if hit.fetched_at.elapsed() < Duration::from_secs(86_400) {
                    return Some(hit.geo.clone());
                }
            }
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
        let resp = self.client.get(url).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body: IpApiResp = resp.json().await.ok()?;
        if body.status != "success" {
            return None;
        }

        let country = normalize_country(body.country_code.as_deref().unwrap_or(""));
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

        let geo = ResolvedGeo {
            country,
            region,
            city,
        };

        if let Ok(mut guard) = self.cache.lock() {
            if guard.len() > 20_000 {
                guard.clear();
            }
            guard.insert(
                ip.to_string(),
                GeoCacheEntry {
                    geo: geo.clone(),
                    fetched_at: Instant::now(),
                },
            );
        }

        Some(geo)
    }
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
    let country_raw = header_str(headers, "x-falcon-country")
        .or_else(|| header_str(headers, "cf-ipcountry"))
        .or_else(|| header_str(headers, "x-geo-country"))
        .or_else(|| header_str(headers, "fastly-geo-country"))
        .or_else(|| header_str(headers, "x-vercel-ip-country"))
        .unwrap_or("");
    let country = normalize_country(country_raw);

    let region_raw = header_str(headers, "x-falcon-region")
        .or_else(|| header_str(headers, "cf-region-code"))
        .or_else(|| header_str(headers, "cf-region"))
        .or_else(|| header_str(headers, "x-geo-region"))
        .unwrap_or("");
    let region = if country == "US" {
        normalize_us_state(region_raw).unwrap_or_default()
    } else {
        truncate_chars(region_raw.trim(), 16).to_ascii_uppercase()
    };

    let city_raw = header_str(headers, "x-falcon-city")
        .or_else(|| header_str(headers, "cf-ipcity"))
        .or_else(|| header_str(headers, "x-geo-city"))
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
    if let Some(purpose) = header_str(headers, "sec-purpose").or_else(|| header_str(headers, "purpose")) {
        if purpose.to_ascii_lowercase().contains("prefetch") {
            return true;
        }
    }
    let ua = header_str(headers, "user-agent").unwrap_or("").to_ascii_lowercase();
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
            !v4.is_private()
                && !v4.is_loopback()
                && !v4.is_link_local()
                && !v4.is_multicast()
                && !v4.is_broadcast()
                && !v4.is_unspecified()
        }
        IpAddr::V6(v6) => {
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && !v6.is_unique_local()
                && !v6.is_unicast_link_local()
        }
    }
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
