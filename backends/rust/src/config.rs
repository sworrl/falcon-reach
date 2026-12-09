// SPDX-License-Identifier: AGPL-3.0-only

use chrono_tz::Tz;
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

impl GeoIpFallback {
    pub fn as_str(&self) -> &'static str {
        match self {
            GeoIpFallback::Auto => "auto",
            GeoIpFallback::Mmdb => "mmdb",
            GeoIpFallback::IpApi => "ip-api",
            GeoIpFallback::None => "none",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CidrRule {
    V4 { net: u32, mask: u32 },
    V6 { net: u128, mask: u128 },
}

impl CidrRule {
    fn from_cidr(raw: &str) -> Option<Self> {
        let s = raw.trim();
        if let Some((ip_str, bits_str)) = s.split_once('/') {
            let ip = canonicalize_ip(ip_str.trim().parse::<IpAddr>().ok()?);
            let bits: u32 = bits_str.trim().parse().ok()?;
            match ip {
                IpAddr::V4(v4) if bits <= 32 => {
                    let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
                    let net = u32::from(v4) & mask;
                    Some(CidrRule::V4 { net, mask })
                }
                IpAddr::V6(v6) if bits <= 128 => {
                    let mask = if bits == 0 { 0 } else { u128::MAX << (128 - bits) };
                    let net = u128::from(v6) & mask;
                    Some(CidrRule::V6 { net, mask })
                }
                _ => None,
            }
        } else {
            let ip = canonicalize_ip(s.parse::<IpAddr>().ok()?);
            match ip {
                IpAddr::V4(v4) => Some(CidrRule::V4 {
                    net: u32::from(v4),
                    mask: u32::MAX,
                }),
                IpAddr::V6(v6) => Some(CidrRule::V6 {
                    net: u128::from(v6),
                    mask: u128::MAX,
                }),
            }
        }
    }

    fn matches(&self, ip: IpAddr) -> bool {
        let ip = canonicalize_ip(ip);
        match (self, ip) {
            (CidrRule::V4 { net, mask }, IpAddr::V4(v4)) => (u32::from(v4) & mask) == *net,
            (CidrRule::V6 { net, mask }, IpAddr::V6(v6)) => (u128::from(v6) & mask) == *net,
            _ => false,
        }
    }
}

const PRIVATE_CIDRS: &[&str] = &[
    "127.0.0.0/8",
    "::1/128",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "100.64.0.0/10",
    "169.254.0.0/16",
    "fc00::/7",
    "fe80::/10",
];

const CLOUDFLARE_CIDRS: &[&str] = &[
    "173.245.48.0/20",
    "103.21.244.0/22",
    "103.22.200.0/22",
    "103.31.4.0/22",
    "141.101.64.0/18",
    "108.162.192.0/18",
    "190.93.240.0/20",
    "188.114.96.0/20",
    "197.234.240.0/22",
    "198.41.128.0/17",
    "162.158.0.0/15",
    "104.16.0.0/13",
    "104.24.0.0/14",
    "172.64.0.0/13",
    "131.0.72.0/22",
    "2400:cb00::/32",
    "2606:4700::/32",
    "2803:f800::/32",
    "2405:b500::/32",
    "2405:8100::/32",
    "2a06:98c0::/29",
    "2c0f:f248::/32",
];

#[derive(Debug, Clone)]
pub struct TrustedProxies {
    rules: Vec<CidrRule>,
}

impl Default for TrustedProxies {
    fn default() -> Self {
        Self::parse_csv("private,cloudflare")
    }
}

impl TrustedProxies {
    pub fn parse_csv(csv: &str) -> Self {
        let mut rules = Vec::new();
        for raw in csv.split(',') {
            let token = raw.trim();
            if token.is_empty() {
                continue;
            }
            if token.eq_ignore_ascii_case("private") || token.eq_ignore_ascii_case("local") {
                for cidr in PRIVATE_CIDRS {
                    if let Some(r) = CidrRule::from_cidr(cidr) {
                        rules.push(r);
                    }
                }
            } else if token.eq_ignore_ascii_case("cloudflare") || token.eq_ignore_ascii_case("cf") {
                for cidr in CLOUDFLARE_CIDRS {
                    if let Some(r) = CidrRule::from_cidr(cidr) {
                        rules.push(r);
                    }
                }
            } else if let Some(r) = CidrRule::from_cidr(token) {
                rules.push(r);
            }
        }
        Self { rules }
    }

    pub fn contains(&self, ip: &IpAddr) -> bool {
        let canon = canonicalize_ip(*ip);
        self.rules.iter().any(|r| r.matches(canon))
    }

    pub fn insert(&mut self, ip: IpAddr) {
        let canon = canonicalize_ip(ip);
        if let Some(r) = match canon {
            IpAddr::V4(v4) => Some(CidrRule::V4 {
                net: u32::from(v4),
                mask: u32::MAX,
            }),
            IpAddr::V6(v6) => Some(CidrRule::V6 {
                net: u128::from(v6),
                mask: u128::MAX,
            }),
        } {
            self.rules.push(r);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }
}

pub fn canonicalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(_) => ip,
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
    }
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub listen_addr: String,
    pub db_path: PathBuf,
    pub hash_salt: String,
    pub salt_mode: SaltMode,
    pub timezone: Tz,
    pub trust_proxy_ips: TrustedProxies,
    pub trust_edge_headers: bool,
    pub geoip_fallback: GeoIpFallback,
    pub geoip_mmdb: Option<PathBuf>,
    pub geoip_auto_update: bool,
    pub geoip_update_hours: u64,
    pub geoip_mmdb_url: Option<String>,
    pub maxmind_license_key: Option<String>,
    pub maxmind_edition_id: String,
    pub geoip_tor_list: bool,
    pub geoip_tor_url: Option<String>,
    pub ignore_private_ips: bool,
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
        Self {
            listen_addr: "127.0.0.1:8096".to_string(),
            db_path: PathBuf::from("./data/falcon-reach.sqlite"),
            hash_salt: String::new(),
            salt_mode: SaltMode::Static,
            timezone: chrono_tz::UTC,
            trust_proxy_ips: TrustedProxies::default(),
            trust_edge_headers: true,
            geoip_fallback: GeoIpFallback::Mmdb,
            geoip_mmdb: None,
            geoip_auto_update: true,
            geoip_update_hours: 168,
            geoip_mmdb_url: None,
            maxmind_license_key: None,
            maxmind_edition_id: "GeoLite2-City".to_string(),
            geoip_tor_list: true,
            geoip_tor_url: None,
            ignore_private_ips: true,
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
            if !v.trim().is_empty() {
                cfg.trust_proxy_ips = TrustedProxies::parse_csv(&v);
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
                _ => GeoIpFallback::Mmdb,
            };
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_MMDB") {
            if !v.trim().is_empty() {
                cfg.geoip_mmdb = Some(PathBuf::from(v.trim()));
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_AUTO_UPDATE") {
            cfg.geoip_auto_update = parse_bool(&v, true);
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_UPDATE_HOURS") {
            if let Ok(n) = v.trim().parse::<u64>() {
                cfg.geoip_update_hours = n.clamp(1, 24 * 60);
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_MMDB_URL") {
            if !v.trim().is_empty() {
                cfg.geoip_mmdb_url = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_MAXMIND_LICENSE_KEY") {
            if !v.trim().is_empty() {
                cfg.maxmind_license_key = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_MAXMIND_EDITION_ID") {
            if !v.trim().is_empty() {
                cfg.maxmind_edition_id = v.trim().to_string();
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_TOR_LIST") {
            cfg.geoip_tor_list = parse_bool(&v, true);
        }
        if let Ok(v) = std::env::var("FALCON_REACH_GEOIP_TOR_URL") {
            if !v.trim().is_empty() {
                cfg.geoip_tor_url = Some(v.trim().to_string());
            }
        }
        if let Ok(v) = std::env::var("FALCON_REACH_IGNORE_PRIVATE_IPS") {
            cfg.ignore_private_ips = parse_bool(&v, true);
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
