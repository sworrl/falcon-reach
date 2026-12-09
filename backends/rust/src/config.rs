// SPDX-License-Identifier: AGPL-3.0-only

use chrono_tz::Tz;
use std::collections::HashSet;
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::str::FromStr;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SaltMode {
    Static,
    Daily,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeoIpFallback {
    Auto,
    Mmdb,
    IpApi,
    None,
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub listen_addr: String,
    pub db_path: PathBuf,
    pub hash_salt: String,
    pub salt_mode: SaltMode,
    pub timezone: Tz,
    pub trust_proxy_ips: HashSet<IpAddr>,
    pub trust_edge_headers: bool,
    pub geoip_fallback: GeoIpFallback,
    pub geoip_mmdb: Option<PathBuf>,
    pub rate_limit_per_min: u32,
    pub rate_limit_burst: u32,
    pub dedup_secs: u64,
    pub cache_ttl_secs: u64,
    pub cors_origins: Vec<String>,
    pub admin_token: Option<String>,
    pub static_dir: Option<PathBuf>,
    pub ignore_bots: bool,
    pub runtime_dir: Option<PathBuf>,
    pub repo: Option<String>,
    pub github_api_url: Option<String>,
    pub github_token: Option<String>,
    pub webhook_secret: Option<String>,
    pub notify_webhook_url: Option<String>,
    pub policy_file: Option<PathBuf>,
    pub manifest_url: Option<String>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        let mut trust_proxy_ips = HashSet::new();
        trust_proxy_ips.insert("127.0.0.1".parse().unwrap());
        trust_proxy_ips.insert("::1".parse().unwrap());
        Self {
            listen_addr: "127.0.0.1:8096".to_string(),
            db_path: PathBuf::from("./data/falcon-reach.sqlite"),
            hash_salt: String::new(),
            salt_mode: SaltMode::Static,
            timezone: chrono_tz::UTC,
            trust_proxy_ips,
            trust_edge_headers: true,
            geoip_fallback: GeoIpFallback::Auto,
            geoip_mmdb: None,
            rate_limit_per_min: 60,
            rate_limit_burst: 20,
            dedup_secs: 0,
            cache_ttl_secs: 5,
            cors_origins: vec!["*".to_string()],
            admin_token: None,
            static_dir: None,
            ignore_bots: true,
            runtime_dir: None,
            repo: None,
            github_api_url: None,
            github_token: None,
            webhook_secret: None,
            notify_webhook_url: None,
            policy_file: None,
            manifest_url: None,
        }
    }
}

impl ServerConfig {
    pub fn from_env() -> Result<Self, String> {
        let mut cfg = Self::default();

        if let Ok(v) = std::env::var("FALCON_REACH_LISTEN_ADDR") {
            if !v.trim().is_empty() {
                cfg.listen_addr = v.trim().to_string();
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_DB_PATH") {
            if !v.trim().is_empty() {
                cfg.db_path = PathBuf::from(v.trim());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_SALT_MODE") {
            cfg.salt_mode = match v.trim().to_ascii_lowercase().as_str() {
                "daily" => SaltMode::Daily,
                _ => SaltMode::Static,
            };
        }
        if let Ok(v) = std::env::var("FALCON_REACH_TIMEZONE") {
            if !v.trim().is_empty() {
                cfg.timezone = Tz::from_str(v.trim())
                    .map_err(|_| format!("invalid FALCON_REACH_TIMEZONE: {}", v.trim()))?;
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_TRUST_PROXY_IPS") {
            for part in v.split(',') {
                let p = part.trim();
                if p.is_empty() {
                    continue;
                }
                if let Ok(ip) = p.parse::<IpAddr>() {
                    cfg.trust_proxy_ips.insert(ip);
                }
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_TRUST_EDGE_HEADERS") {
            cfg.trust_edge_headers = parse_bool(&v, true);
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_FALLBACK") {
            cfg.geoip_fallback = match v.trim().to_ascii_lowercase().as_str() {
                "auto" => GeoIpFallback::Auto,
                "mmdb" => GeoIpFallback::Mmdb,
                "ip-api" | "ipapi" => GeoIpFallback::IpApi,
                "none" | "off" | "false" => GeoIpFallback::None,
                _ => GeoIpFallback::Auto,
            };
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_MMDB") {
            if !v.trim().is_empty() {
                cfg.geoip_mmdb = Some(PathBuf::from(v.trim()));
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_RATE_LIMIT_PER_MIN") {
            if let Ok(n) = v.trim().parse::<u32>() {
                cfg.rate_limit_per_min = n;
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_RATE_LIMIT_BURST") {
            if let Ok(n) = v.trim().parse::<u32>() {
                cfg.rate_limit_burst = n.max(1);
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_DEDUP_SECS") {
            if let Ok(n) = v.trim().parse::<u64>() {
                cfg.dedup_secs = n;
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_CACHE_TTL_SECS") {
            if let Ok(n) = v.trim().parse::<u64>() {
                cfg.cache_ttl_secs = n;
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_CORS_ORIGINS") {
            let parsed: Vec<String> = v
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !parsed.is_empty() {
                cfg.cors_origins = parsed;
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_ADMIN_TOKEN") {
            if !v.trim().is_empty() {
                cfg.admin_token = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_STATIC_DIR") {
            if !v.trim().is_empty() {
                cfg.static_dir = Some(PathBuf::from(v.trim()));
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_IGNORE_BOTS") {
            cfg.ignore_bots = parse_bool(&v, true);
        }
        if let Ok(v) = std::env::var("FALCON_REACH_RUNTIME_DIR")
            .or_else(|_| std::env::var("FALCON_REACH_DATA_DIR"))
        {
            if !v.trim().is_empty() {
                cfg.runtime_dir = Some(PathBuf::from(v.trim()));
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_REPO") {
            if !v.trim().is_empty() {
                cfg.repo = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GITHUB_API_URL") {
            if !v.trim().is_empty() {
                cfg.github_api_url = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GITHUB_TOKEN") {
            if !v.trim().is_empty() {
                cfg.github_token = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_WEBHOOK_SECRET") {
            if !v.trim().is_empty() {
                cfg.webhook_secret = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_NOTIFY_WEBHOOK") {
            if !v.trim().is_empty() {
                cfg.notify_webhook_url = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_POLICY_FILE") {
            if !v.trim().is_empty() {
                cfg.policy_file = Some(PathBuf::from(v.trim()));
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_MANIFEST_URL") {
            if !v.trim().is_empty() {
                cfg.manifest_url = Some(v.trim().to_string());
            }
        }

        let explicit_salt = std::env::var("FALCON_REACH_HASH_SALT").ok();
        cfg.hash_salt = resolve_or_create_salt(&cfg.db_path, explicit_salt.as_deref())?;

        Ok(cfg)
    }
}

pub fn resolve_or_create_salt(db_path: &Path, explicit: Option<&str>) -> Result<String, String> {
    if let Some(s) = explicit {
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create db directory {}: {e}", parent.display()))?;
        }
    }

    let salt_file = salt_file_for(db_path);
    if let Ok(existing) = fs::read_to_string(&salt_file) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }

    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).map_err(|e| format!("getrandom failed: {e}"))?;
    let generated = hex::encode(buf);
    fs::write(&salt_file, format!("{generated}\n"))
        .map_err(|e| format!("failed to write salt file {}: {e}", salt_file.display()))?;
    Ok(generated)
}

fn salt_file_for(db_path: &Path) -> PathBuf {
    let mut name = db_path
        .file_name()
        .map(|s| s.to_os_string())
        .unwrap_or_else(|| "falcon-reach".into());
    name.push(".salt");
    db_path.with_file_name(name)
}

fn parse_bool(raw: &str, fallback: bool) -> bool {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => fallback,
    }
}
