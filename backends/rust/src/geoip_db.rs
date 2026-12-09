// SPDX-License-Identifier: AGPL-3.0-only

use crate::config::canonicalize_ip;
use crate::geo::{is_public_ip, normalize_country, normalize_us_state, truncate_chars, ResolvedGeo};
use chrono::{Datelike, Utc};
use flate2::read::GzDecoder;
use reqwest::header::{ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED, USER_AGENT};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Cursor, Read};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex as AsyncMutex;

pub const DEFAULT_DBIP_JSDELIVR_URL: &str =
    "https://cdn.jsdelivr.net/npm/dbip-city-lite/dbip-city-lite.mmdb.gz";
pub const DEFAULT_GEOLITE_P3TERX_URL: &str =
    "https://github.com/P3TERX/GeoLite.mmdb/releases/latest/download/GeoLite2-City.mmdb";
pub const DEFAULT_GEOLITE_JSDELIVR_URL: &str =
    "https://cdn.jsdelivr.net/npm/geolite2-city/GeoLite2-City.mmdb.gz";
pub const DEFAULT_TOR_EXIT_URL: &str = "https://check.torproject.org/torbulkexitlist";
pub const BACKUP_TOR_EXIT_URL: &str = "https://www.dan.me.uk/torlist/?exit";

#[derive(Debug, Clone)]
pub struct GeoIpDbConfig {
    pub data_dir: PathBuf,
    pub explicit_mmdb: Option<PathBuf>,
    pub auto_update: bool,
    pub update_hours: u64,
    pub mmdb_url: Option<String>,
    pub maxmind_license_key: Option<String>,
    pub maxmind_edition_id: String,
    pub tor_list_enabled: bool,
    pub tor_list_url: Option<String>,
    pub fallback_mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GeoIpDbState {
    pub loaded: bool,
    pub operator_managed: bool,
    pub mmdb_path: String,
    pub source_url: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub updated_at: i64,
    pub last_check_at: i64,
    pub last_status: String,
    pub last_error: String,
    pub etag: String,
    pub last_modified: String,
    pub auto_update: bool,
    pub update_hours: u64,
    pub fallback_mode: String,
    pub tor_exit_count: usize,
    pub tor_updated_at: i64,
}

#[derive(Default)]
pub struct GeoDiagnostics {
    pub resolved_edge: AtomicU64,
    pub resolved_mmdb: AtomicU64,
    pub resolved_tor_list: AtomicU64,
    pub resolved_ipapi: AtomicU64,
    pub resolved_secondary: AtomicU64,
    pub resolved_uid_reuse: AtomicU64,
    pub unknown_private_ip: AtomicU64,
    pub unknown_untrusted_proxy: AtomicU64,
    pub unknown_rate_limited: AtomicU64,
    pub unknown_lookup_miss: AtomicU64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeoDiagnosticsSnapshot {
    pub resolved_edge: u64,
    pub resolved_mmdb: u64,
    pub resolved_tor_list: u64,
    pub resolved_ipapi: u64,
    pub resolved_secondary: u64,
    pub resolved_uid_reuse: u64,
    pub unknown_private_ip: u64,
    pub unknown_untrusted_proxy: u64,
    pub unknown_rate_limited: u64,
    pub unknown_lookup_miss: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeoResolutionSource {
    Edge,
    Mmdb,
    TorList,
    IpApi,
    Secondary,
    UidReuse,
    PrivateIp,
    UntrustedProxy,
    RateLimited,
    LookupMiss,
}

impl GeoResolutionSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            GeoResolutionSource::Edge => "edge",
            GeoResolutionSource::Mmdb => "mmdb",
            GeoResolutionSource::TorList => "tor_list",
            GeoResolutionSource::IpApi => "ipapi",
            GeoResolutionSource::Secondary => "secondary",
            GeoResolutionSource::UidReuse => "uid_reuse",
            GeoResolutionSource::PrivateIp => "private_ip",
            GeoResolutionSource::UntrustedProxy => "untrusted_proxy",
            GeoResolutionSource::RateLimited => "rate_limited",
            GeoResolutionSource::LookupMiss => "lookup_miss",
        }
    }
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

pub struct GeoIpDbManager {
    data_dir: PathBuf,
    mmdb_path: PathBuf,
    state_path: PathBuf,
    tor_path: PathBuf,
    operator_managed: bool,
    config: GeoIpDbConfig,
    client: reqwest::Client,
    reader: RwLock<Option<Arc<maxminddb::Reader<Vec<u8>>>>>,
    tor_exits: RwLock<HashSet<IpAddr>>,
    state: Mutex<GeoIpDbState>,
    update_lock: AsyncMutex<()>,
    pub diagnostics: GeoDiagnostics,
    mmdb_generation: AtomicU64,
}

impl GeoIpDbManager {
    pub fn new(config: GeoIpDbConfig) -> Result<Self, String> {
        fs::create_dir_all(&config.data_dir)
            .map_err(|e| format!("failed to create geoip dir {}: {e}", config.data_dir.display()))?;

        let default_mmdb_path = config.data_dir.join("falcon-reach-geoip.mmdb");
        let (mmdb_path, operator_managed) = match &config.explicit_mmdb {
            Some(p) if config.mmdb_url.is_none() && p != &default_mmdb_path => (p.clone(), true),
            Some(p) => (p.clone(), false),
            None => (default_mmdb_path, false),
        };

        let state_path = config.data_dir.join("geoip-state.json");
        let tor_path = config.data_dir.join("tor-exits.txt");

        let mut st = fs::read(&state_path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<GeoIpDbState>(&raw).ok())
            .unwrap_or_default();
        st.operator_managed = operator_managed;
        st.mmdb_path = mmdb_path.display().to_string();
        st.auto_update = config.auto_update;
        st.update_hours = config.update_hours;
        st.fallback_mode = config.fallback_mode.clone();

        let initial_reader = if config.explicit_mmdb.is_some() {
            let bytes = fs::read(&mmdb_path)
                .map_err(|e| format!("failed to open MMDB {}: {e}", mmdb_path.display()))?;
            let r = maxminddb::Reader::from_source(bytes.clone())
                .map_err(|e| format!("failed to parse MMDB {}: {e}", mmdb_path.display()))?;
            st.loaded = true;
            st.size_bytes = bytes.len() as u64;
            st.sha256 = sha256_hex(&bytes);
            if st.source_url.is_empty() {
                st.source_url = "explicit".to_string();
            }
            if st.last_status.is_empty() {
                st.last_status = "loaded".to_string();
            }
            Some(Arc::new(r))
        } else if mmdb_path.exists() {
            match fs::read(&mmdb_path) {
                Ok(bytes) => match maxminddb::Reader::from_source(bytes.clone()) {
                    Ok(r) => {
                        st.loaded = true;
                        st.size_bytes = bytes.len() as u64;
                        st.sha256 = sha256_hex(&bytes);
                        if st.last_status.is_empty() {
                            st.last_status = "loaded".to_string();
                        }
                        Some(Arc::new(r))
                    }
                    Err(e) => {
                        st.loaded = false;
                        st.last_status = "corrupt".to_string();
                        st.last_error = format!("existing MMDB invalid: {e}");
                        None
                    }
                },
                Err(_) => None,
            }
        } else {
            st.loaded = false;
            if st.last_status.is_empty() {
                st.last_status = "uninitialized".to_string();
            }
            None
        };

        let mut initial_tor = HashSet::new();
        if config.tor_list_enabled && tor_path.exists() {
            if let Ok(raw) = fs::read_to_string(&tor_path) {
                initial_tor = parse_tor_exit_list(&raw);
                st.tor_exit_count = initial_tor.len();
            }
        }

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .map_err(|e| format!("failed to build geoip client: {e}"))?;

        let initial_gen = if config.explicit_mmdb.is_some() { 1 } else { 0 };
        Ok(Self {
            data_dir: config.data_dir.clone(),
            mmdb_path,
            state_path,
            tor_path,
            operator_managed,
            config,
            client,
            reader: RwLock::new(initial_reader),
            tor_exits: RwLock::new(initial_tor),
            state: Mutex::new(st),
            update_lock: AsyncMutex::new(()),
            diagnostics: GeoDiagnostics::default(),
            mmdb_generation: AtomicU64::new(initial_gen),
        })
    }

    pub fn generation(&self) -> u64 {
        self.mmdb_generation.load(Ordering::Relaxed)
    }

    pub fn has_mmdb(&self) -> bool {
        self.reader
            .read()
            .map(|r| r.is_some())
            .unwrap_or(false)
    }

    pub fn is_tor_exit(&self, ip: IpAddr) -> bool {
        if !self.config.tor_list_enabled {
            return false;
        }
        let canon = canonicalize_ip(ip);
        self.tor_exits
            .read()
            .map(|set| set.contains(&canon))
            .unwrap_or(false)
    }

    pub fn lookup_mmdb(&self, ip: IpAddr) -> Option<ResolvedGeo> {
        let canon = canonicalize_ip(ip);
        if !is_public_ip(canon) {
            return None;
        }
        let guard = self.reader.read().ok()?;
        let reader = guard.as_ref()?;
        lookup_reader(reader, canon)
    }

    pub fn diagnostics_snapshot(&self) -> GeoDiagnosticsSnapshot {
        let d = &self.diagnostics;
        GeoDiagnosticsSnapshot {
            resolved_edge: d.resolved_edge.load(Ordering::Relaxed),
            resolved_mmdb: d.resolved_mmdb.load(Ordering::Relaxed),
            resolved_tor_list: d.resolved_tor_list.load(Ordering::Relaxed),
            resolved_ipapi: d.resolved_ipapi.load(Ordering::Relaxed),
            resolved_secondary: d.resolved_secondary.load(Ordering::Relaxed),
            resolved_uid_reuse: d.resolved_uid_reuse.load(Ordering::Relaxed),
            unknown_private_ip: d.unknown_private_ip.load(Ordering::Relaxed),
            unknown_untrusted_proxy: d.unknown_untrusted_proxy.load(Ordering::Relaxed),
            unknown_rate_limited: d.unknown_rate_limited.load(Ordering::Relaxed),
            unknown_lookup_miss: d.unknown_lookup_miss.load(Ordering::Relaxed),
        }
    }

    pub fn status(&self) -> GeoIpDbState {
        let mut st = self.state.lock().map(|g| g.clone()).unwrap_or_default();
        st.loaded = self.has_mmdb();
        st.tor_exit_count = self.tor_exits.read().map(|s| s.len()).unwrap_or(0);
        st
    }

    pub fn record_resolution(&self, source: GeoResolutionSource) {
        let d = &self.diagnostics;
        match source {
            GeoResolutionSource::Edge => d.resolved_edge.fetch_add(1, Ordering::Relaxed),
            GeoResolutionSource::Mmdb => d.resolved_mmdb.fetch_add(1, Ordering::Relaxed),
            GeoResolutionSource::TorList => d.resolved_tor_list.fetch_add(1, Ordering::Relaxed),
            GeoResolutionSource::IpApi => d.resolved_ipapi.fetch_add(1, Ordering::Relaxed),
            GeoResolutionSource::Secondary => d.resolved_secondary.fetch_add(1, Ordering::Relaxed),
            GeoResolutionSource::UidReuse => d.resolved_uid_reuse.fetch_add(1, Ordering::Relaxed),
            GeoResolutionSource::PrivateIp => d.unknown_private_ip.fetch_add(1, Ordering::Relaxed),
            GeoResolutionSource::UntrustedProxy => {
                d.unknown_untrusted_proxy.fetch_add(1, Ordering::Relaxed)
            }
            GeoResolutionSource::RateLimited => {
                d.unknown_rate_limited.fetch_add(1, Ordering::Relaxed)
            }
            GeoResolutionSource::LookupMiss => {
                d.unknown_lookup_miss.fetch_add(1, Ordering::Relaxed)
            }
        };
    }

    fn save_state_locked(&self, st: &GeoIpDbState) {
        if let Ok(bytes) = serde_json::to_vec_pretty(st) {
            let tmp = self.state_path.with_extension("json.tmp");
            if fs::write(&tmp, bytes).is_ok() {
                let _ = fs::rename(&tmp, &self.state_path);
            }
        }
    }

    fn upstream_mmdb_urls(&self) -> Vec<String> {
        if let Some(ref custom) = self.config.mmdb_url {
            return vec![custom.clone()];
        }
        let mut urls = Vec::new();
        if let Some(ref key) = self.config.maxmind_license_key {
            if !key.trim().is_empty() {
                urls.push(format!(
                    "https://download.maxmind.com/app/geoip_download?edition_id={}&license_key={}&suffix=tar.gz",
                    self.config.maxmind_edition_id.trim(),
                    key.trim()
                ));
            }
        }
        let now = Utc::now();
        let cur_ym = format!("{:04}-{:02}", now.year(), now.month());
        let (prev_y, prev_m) = if now.month() == 1 {
            (now.year() - 1, 12)
        } else {
            (now.year(), now.month() - 1)
        };
        let prev_ym = format!("{prev_y:04}-{prev_m:02}");
        urls.push(format!(
            "https://download.db-ip.com/free/dbip-city-lite-{cur_ym}.mmdb.gz"
        ));
        urls.push(format!(
            "https://download.db-ip.com/free/dbip-city-lite-{prev_ym}.mmdb.gz"
        ));
        urls.push(DEFAULT_GEOLITE_P3TERX_URL.to_string());
        urls.push(DEFAULT_DBIP_JSDELIVR_URL.to_string());
        urls.push(DEFAULT_GEOLITE_JSDELIVR_URL.to_string());
        urls
    }

    fn tor_urls(&self) -> Vec<String> {
        if let Some(ref custom) = self.config.tor_list_url {
            return vec![custom.clone()];
        }
        vec![
            DEFAULT_TOR_EXIT_URL.to_string(),
            BACKUP_TOR_EXIT_URL.to_string(),
        ]
    }

    pub async fn update_tor_exits(&self) -> Result<usize, String> {
        if !self.config.tor_list_enabled {
            return Ok(0);
        }
        let mut last_err = String::from("no Tor exit list sources");
        for url in self.tor_urls() {
            let resp = match self
                .client
                .get(&url)
                .header(USER_AGENT, "falcontechnix-falcon-reach-geoip")
                .send()
                .await
            {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("{url}: {e}");
                    continue;
                }
            };
            if !resp.status().is_success() {
                last_err = format!("{url}: HTTP {}", resp.status());
                continue;
            }
            let text = match resp.text().await {
                Ok(t) => t,
                Err(e) => {
                    last_err = format!("{url}: read error: {e}");
                    continue;
                }
            };
            let parsed = parse_tor_exit_list(&text);
            if parsed.is_empty() {
                last_err = format!("{url}: parsed 0 exit IPs");
                continue;
            }
            let count = parsed.len();
            if let Some(parent) = self.tor_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let tmp = self.data_dir.join(".staging-tor-exits.txt");
            if fs::write(&tmp, text.as_bytes()).is_ok() {
                if self.tor_path.exists() {
                    let _ = fs::remove_file(&self.tor_path);
                }
                let _ = fs::rename(&tmp, &self.tor_path);
            }
            if let Ok(mut guard) = self.tor_exits.write() {
                *guard = parsed;
            }
            let now = Utc::now().timestamp();
            if let Ok(mut st) = self.state.lock() {
                st.tor_exit_count = count;
                st.tor_updated_at = now;
                self.save_state_locked(&st);
            }
            return Ok(count);
        }
        Err(last_err)
    }

    pub async fn update_mmdb(&self, force: bool) -> Result<GeoIpDbState, String> {
        if self.operator_managed {
            return Ok(self.status());
        }
        let now = Utc::now().timestamp();
        let (prev_source, prev_etag, prev_lm) = self
            .state
            .lock()
            .map(|g| (g.source_url.clone(), g.etag.clone(), g.last_modified.clone()))
            .unwrap_or_default();

        let mut last_err = String::from("no GeoIP upstream sources configured");
        for url in self.upstream_mmdb_urls() {
            let mut req = self
                .client
                .get(&url)
                .header(USER_AGENT, "falcontechnix-falcon-reach-geoip");
            if !force && url == prev_source && self.has_mmdb() {
                if !prev_etag.is_empty() {
                    req = req.header(IF_NONE_MATCH, prev_etag.as_str());
                }
                if !prev_lm.is_empty() {
                    req = req.header(IF_MODIFIED_SINCE, prev_lm.as_str());
                }
            }
            let resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("{url}: {e}");
                    continue;
                }
            };
            if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
                if let Ok(mut st) = self.state.lock() {
                    st.last_check_at = now;
                    st.last_status = "up_to_date".to_string();
                    st.last_error.clear();
                    self.save_state_locked(&st);
                    return Ok(st.clone());
                }
            }
            if !resp.status().is_success() {
                last_err = format!("{url}: HTTP {}", resp.status());
                continue;
            }
            let next_etag = resp
                .headers()
                .get(ETAG)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let next_lm = resp
                .headers()
                .get(LAST_MODIFIED)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string())
                .unwrap_or_default();

            let raw = match resp.bytes().await {
                Ok(b) => b.to_vec(),
                Err(e) => {
                    last_err = format!("{url}: body error: {e}");
                    continue;
                }
            };
            let (mmdb_bytes, reader) = match decode_and_validate_mmdb(raw) {
                Ok(v) => v,
                Err(e) => {
                    last_err = format!("{url}: {e}");
                    continue;
                }
            };

            let sha = sha256_hex(&mmdb_bytes);
            let size = mmdb_bytes.len() as u64;
            if let Some(parent) = self.mmdb_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let stage_path = self.data_dir.join(format!(".staging-{nanos}.mmdb"));
            fs::write(&stage_path, &mmdb_bytes).map_err(|e| e.to_string())?;
            if self.mmdb_path.exists() {
                let _ = fs::remove_file(&self.mmdb_path);
            }
            if let Err(e) = fs::rename(&stage_path, &self.mmdb_path) {
                let _ = fs::remove_file(&stage_path);
                return Err(format!("failed to replace {}: {e}", self.mmdb_path.display()));
            }

            if let Ok(mut guard) = self.reader.write() {
                *guard = Some(Arc::new(reader));
            }
            self.mmdb_generation.fetch_add(1, Ordering::Relaxed);

            if let Ok(mut st) = self.state.lock() {
                st.loaded = true;
                st.source_url = url;
                st.sha256 = sha;
                st.size_bytes = size;
                st.updated_at = now;
                st.last_check_at = now;
                st.last_status = "updated".to_string();
                st.last_error.clear();
                st.etag = next_etag;
                st.last_modified = next_lm;
                self.save_state_locked(&st);
                return Ok(st.clone());
            }
        }

        if let Ok(mut st) = self.state.lock() {
            st.last_check_at = now;
            st.last_status = "error".to_string();
            st.last_error = last_err.clone();
            self.save_state_locked(&st);
        }
        Err(last_err)
    }

    pub async fn update_now(&self, force: bool) -> Result<GeoIpDbState, String> {
        let _guard = self.update_lock.lock().await;
        let mut mmdb_err: Option<String> = None;
        if let Err(e) = self.update_mmdb(force).await {
            mmdb_err = Some(e);
        }
        if self.config.tor_list_enabled {
            if let Err(e) = self.update_tor_exits().await {
                tracing::warn!(error = %e, "falcon-reach Tor exit list refresh failed");
            }
        }
        let st = self.status();
        if let Some(e) = mmdb_err {
            if !st.loaded {
                return Err(e);
            }
        }
        Ok(st)
    }

    fn should_update_mmdb(&self) -> bool {
        if self.operator_managed || !self.config.auto_update {
            return false;
        }
        if !self.has_mmdb() {
            return true;
        }
        let st = self.status();
        let interval = (self.config.update_hours as i64) * 3600;
        let now = Utc::now().timestamp();
        now - st.updated_at >= interval
    }

    fn should_update_tor(&self) -> bool {
        if !self.config.tor_list_enabled {
            return false;
        }
        let st = self.status();
        if st.tor_exit_count == 0 {
            return true;
        }
        let now = Utc::now().timestamp();
        now - st.tor_updated_at >= 6 * 3600
    }

    pub fn spawn_updater(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if self.should_update_mmdb() || self.should_update_tor() {
                if self.should_update_mmdb() {
                    match self.update_mmdb(false).await {
                        Ok(st) => {
                            tracing::info!(source = %st.source_url, size_bytes = st.size_bytes, "falcon-reach GeoIP DB ready");
                        }
                        Err(err) => {
                            tracing::warn!(%err, "falcon-reach startup GeoIP DB fetch failed");
                        }
                    }
                }
                if self.should_update_tor() {
                    if let Err(err) = self.update_tor_exits().await {
                        tracing::warn!(%err, "falcon-reach startup Tor exit list fetch failed");
                    }
                }
            }

            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(3600));
            loop {
                ticker.tick().await;
                if self.should_update_mmdb() {
                    if let Err(err) = self.update_mmdb(false).await {
                        tracing::warn!(%err, "falcon-reach scheduled GeoIP DB update failed");
                    }
                }
                if self.should_update_tor() {
                    if let Err(err) = self.update_tor_exits().await {
                        tracing::warn!(%err, "falcon-reach scheduled Tor exit list update failed");
                    }
                }
            }
        })
    }
}

pub fn decode_and_validate_mmdb(
    mut raw: Vec<u8>,
) -> Result<(Vec<u8>, maxminddb::Reader<Vec<u8>>), String> {
    if raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
        let mut dec = GzDecoder::new(Cursor::new(&raw));
        let mut unpacked = Vec::new();
        dec.read_to_end(&mut unpacked)
            .map_err(|e| format!("gzip decompress failed: {e}"))?;
        raw = unpacked;
    }

    if raw.len() > 265 && &raw[257..262] == b"ustar" {
        let mut archive = tar::Archive::new(Cursor::new(&raw));
        let mut found = None;
        let entries = archive
            .entries()
            .map_err(|e| format!("tar read failed: {e}"))?;
        for entry_res in entries {
            let mut entry = entry_res.map_err(|e| format!("tar entry failed: {e}"))?;
            let path = entry
                .path()
                .map_err(|e| format!("tar path failed: {e}"))?
                .to_string_lossy()
                .to_ascii_lowercase();
            if path.ends_with(".mmdb") {
                let mut buf = Vec::new();
                entry
                    .read_to_end(&mut buf)
                    .map_err(|e| format!("tar extract failed: {e}"))?;
                found = Some(buf);
                break;
            }
        }
        raw = found.ok_or_else(|| "tar archive contained no .mmdb file".to_string())?;
    }

    if raw.len() < 128 {
        return Err("MMDB payload too small".to_string());
    }
    let reader = maxminddb::Reader::from_source(raw.clone())
        .map_err(|e| format!("invalid MMDB format: {e}"))?;
    let canary: IpAddr = "8.8.8.8".parse().unwrap();
    let geo = lookup_reader(&reader, canary)
        .ok_or_else(|| "MMDB canary lookup for 8.8.8.8 failed".to_string())?;
    if geo.country == "??" {
        return Err("MMDB canary lookup for 8.8.8.8 returned unknown country".to_string());
    }
    Ok((raw, reader))
}

fn lookup_reader(reader: &maxminddb::Reader<Vec<u8>>, ip: IpAddr) -> Option<ResolvedGeo> {
    let rec: MmdbRecord = reader.lookup(ip).ok()?;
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

pub fn parse_tor_exit_list(raw: &str) -> HashSet<IpAddr> {
    let mut set = HashSet::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let token = trimmed.split_whitespace().next().unwrap_or("");
        if let Ok(ip) = token.parse::<IpAddr>() {
            set.insert(canonicalize_ip(ip));
        }
    }
    set
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}
