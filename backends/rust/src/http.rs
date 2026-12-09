// SPDX-License-Identifier: AGPL-3.0-only

use crate::config::{canonicalize_ip, SaltMode, ServerConfig};
use crate::geo::{
    extract_client_ip_detailed, extract_edge_geo, hash_visitor_uid, is_bot_or_prefetch,
    is_private_or_local_ip, is_public_ip, GeoResolver, ResolvedGeo,
};
use crate::geoip_db::{GeoIpDbConfig, GeoResolutionSource};
use crate::policy::Policy;
use crate::ratelimit::TrafficGuards;
use crate::store::{format_day, normalize_site_filter, VisitRecord, VisitStore};
use crate::updater::{is_valid_hex_sha, verify_webhook_signature, RuntimeUpdater, UpdaterConfig};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path as AxumPath, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use serde::Deserialize;
use std::fs;
use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use subtle::ConstantTimeEq;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::ServeDir;

const TRANSPARENT_GIF_1X1: &[u8] = &[
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff, 0xff, 0xff,
    0x00, 0x00, 0x00, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
];

#[derive(Default)]
struct MetricsCounters {
    visits_recorded: AtomicU64,
    visits_skipped_bot: AtomicU64,
    visits_skipped_private_ip: AtomicU64,
    visits_deduped: AtomicU64,
    visits_rate_limited: AtomicU64,
    visitor_queries: AtomicU64,
}

#[derive(Clone)]
pub struct AppState {
    pub config: ServerConfig,
    pub store: Arc<VisitStore>,
    pub guards: Arc<TrafficGuards>,
    pub geo: GeoResolver,
    pub updater: Arc<RuntimeUpdater>,
    metrics: Arc<MetricsCounters>,
}

impl AppState {
    pub fn new(config: ServerConfig) -> Result<Self, String> {
        let runtime_dir = config.runtime_dir.clone().unwrap_or_else(|| {
            config
                .db_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."))
                .join("runtime")
        });
        let geo = GeoResolver::from_db_config(GeoIpDbConfig {
            data_dir: runtime_dir.join("geoip"),
            explicit_mmdb: config.geoip_mmdb.clone(),
            auto_update: config.geoip_auto_update,
            update_hours: config.geoip_update_hours,
            mmdb_url: config.geoip_mmdb_url.clone(),
            maxmind_license_key: config.maxmind_license_key.clone(),
            maxmind_edition_id: config.maxmind_edition_id.clone(),
            tor_list_enabled: config.geoip_tor_list,
            tor_list_url: config.geoip_tor_url.clone(),
            fallback_mode: config.geoip_fallback.as_str().to_string(),
        })?;
        let store = Arc::new(VisitStore::open(&config.db_path, config.cache_ttl_secs)?);
        let guards = Arc::new(TrafficGuards::new(
            config.rate_limit_per_min,
            config.rate_limit_burst,
            config.dedup_secs,
        ));
        let updater = Arc::new(RuntimeUpdater::new(UpdaterConfig {
            data_dir: runtime_dir,
            repo: config.repo.clone(),
            github_api_base: config.github_api_url.clone(),
            github_token: config.github_token.clone(),
            webhook_secret: config.webhook_secret.clone(),
            notify_webhook_url: config.notify_webhook_url.clone(),
            policy_file_path: config.policy_file.clone(),
            manifest_url: config.manifest_url.clone(),
            failure_threshold: None,
            default_policy: None,
        })?);
        Ok(Self {
            config,
            store,
            guards,
            geo,
            updater,
            metrics: Arc::new(MetricsCounters::default()),
        })
    }
}

pub fn build_router(state: AppState) -> Router {
    let cors = build_cors(&state.config.cors_origins);

    let mut router = Router::new()
        .route("/healthz", get(handle_healthz))
        .route("/api/visit", post(handle_post_visit))
        .route("/api/pixel.gif", get(handle_pixel_gif))
        .route("/api/visitors", get(handle_get_visitors))
        .route("/api/live", get(handle_live))
        .route("/api/export", get(handle_export))
        .route("/api/import", post(handle_import))
        .route("/metrics", get(handle_metrics))
        .route("/falcon-reach-runtime/manifest.json", get(handle_runtime_manifest))
        .route("/falcon-reach-runtime/report-failure", post(handle_runtime_report_failure))
        .route("/falcon-reach-runtime/:sha/:file", get(handle_runtime_asset))
        .route("/webhooks/falcon-reach", post(handle_github_webhook));

    if state
        .config
        .admin_token
        .as_deref()
        .map(|t| !t.is_empty())
        .unwrap_or(false)
    {
        router = router
            .route("/api/falcon-reach/status", get(handle_admin_updater_status))
            .route(
                "/api/falcon-reach/policy",
                put(handle_admin_updater_policy).post(handle_admin_updater_policy),
            )
            .route("/api/falcon-reach/check", post(handle_admin_updater_check))
            .route("/api/falcon-reach/apply", post(handle_admin_updater_apply))
            .route("/api/falcon-reach/rollback", post(handle_admin_updater_rollback))
            .route("/api/falcon-reach/geoip/status", get(handle_admin_geoip_status))
            .route("/api/falcon-reach/geoip/update", post(handle_admin_geoip_update))
            .route("/api/falcon-reach/geoip/lookup", post(handle_admin_geoip_lookup))
            .route(
                "/api/falcon-reach/backfill-unknowns",
                post(handle_admin_backfill_unknowns),
            );
    }

    if let Some(static_dir) = &state.config.static_dir {
        router = router.nest_service("/assets", ServeDir::new(static_dir));
    }

    router.layer(cors).with_state(state)
}

fn build_cors(origins: &[String]) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::OPTIONS])
        .allow_headers(Any);
    if origins.iter().any(|o| o == "*") {
        base.allow_origin(Any)
    } else {
        let parsed: Vec<HeaderValue> = origins
            .iter()
            .filter_map(|o| HeaderValue::from_str(o).ok())
            .collect();
        base.allow_origin(parsed)
    }
}

async fn handle_healthz() -> impl IntoResponse {
    (StatusCode::OK, Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
struct SiteQuery {
    site: Option<String>,
    exclude_unknown: Option<String>,
}

#[derive(Deserialize, Default)]
struct VisitBody {
    site: Option<String>,
}

async fn handle_post_visit(
    State(state): State<AppState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Query(q): Query<SiteQuery>,
    body: Bytes,
) -> impl IntoResponse {
    let parsed_body = if body.is_empty() {
        VisitBody::default()
    } else {
        serde_json::from_slice::<VisitBody>(&body).unwrap_or_default()
    };
    let site_raw = q.site.or(parsed_body.site);
    let site = normalize_site_filter(site_raw.as_deref());
    let site = if site == "all" {
        "default".to_string()
    } else {
        site
    };

    record_visit_internal(&state, peer.map(|p| p.0.ip()), &headers, &site).await
}

async fn handle_pixel_gif(
    State(state): State<AppState>,
    peer: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Query(q): Query<SiteQuery>,
) -> impl IntoResponse {
    let site = normalize_site_filter(q.site.as_deref());
    let site = if site == "all" {
        "default".to_string()
    } else {
        site
    };

    let (status, _) = record_visit_internal(&state, peer.map(|p| p.0.ip()), &headers, &site).await;
    if status == StatusCode::TOO_MANY_REQUESTS {
        return (StatusCode::TOO_MANY_REQUESTS, [(CACHE_CONTROL, "no-store")], &[][..]).into_response();
    }

    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, "image/gif"),
            (CACHE_CONTROL, "no-store, no-cache, must-revalidate"),
        ],
        TRANSPARENT_GIF_1X1,
    )
        .into_response()
}

async fn record_visit_internal(
    state: &AppState,
    peer_ip: Option<IpAddr>,
    headers: &HeaderMap,
    site: &str,
) -> (StatusCode, Json<serde_json::Value>) {
    if state.config.ignore_bots && is_bot_or_prefetch(headers) {
        state.metrics.visits_skipped_bot.fetch_add(1, Ordering::Relaxed);
        return (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "ignored": "bot_or_prefetch" })),
        );
    }

    let extracted = extract_client_ip_detailed(headers, peer_ip, &state.config.trust_proxy_ips);
    let ip = extracted.ip;
    let edge_geo = if state.config.trust_edge_headers {
        extract_edge_geo(headers)
    } else {
        ResolvedGeo::default()
    };

    if state.config.ignore_private_ips && edge_geo.country == "??" {
        if let Ok(parsed) = ip.parse::<IpAddr>() {
            if is_private_or_local_ip(parsed) {
                state
                    .metrics
                    .visits_skipped_private_ip
                    .fetch_add(1, Ordering::Relaxed);
                let reason = if !extracted.peer_trusted && extracted.had_forwarded_headers {
                    GeoResolutionSource::UntrustedProxy
                } else {
                    GeoResolutionSource::PrivateIp
                };
                state.geo.db().record_resolution(reason);
                return (
                    StatusCode::OK,
                    Json(serde_json::json!({ "ok": true, "ignored": "private_ip" })),
                );
            }
        }
    }

    if !state.guards.allow_rate(&ip) {
        state.metrics.visits_rate_limited.fetch_add(1, Ordering::Relaxed);
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({ "ok": false, "error": "rate_limited" })),
        );
    }

    let now = Utc::now().timestamp();
    let day = format_day(now, state.config.timezone);
    let effective_salt = match state.config.salt_mode {
        SaltMode::Static => state.config.hash_salt.clone(),
        SaltMode::Daily => format!("{}:{day}", state.config.hash_salt),
    };
    let uid = hash_visitor_uid(&effective_salt, &ip);

    if state.guards.should_dedup(site, &uid) {
        state.metrics.visits_deduped.fetch_add(1, Ordering::Relaxed);
        return (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "deduped": true })),
        );
    }

    let (mut geo, mut source) = state
        .geo
        .resolve_with_source(
            &ip,
            state.config.geoip_fallback,
            edge_geo,
            extracted.peer_trusted,
            extracted.had_forwarded_headers,
        )
        .await;

    if geo.country == "??" {
        if let Ok(Some((cc, reg, city))) = state.store.lookup_known_geo_by_uid(&uid) {
            geo.country = cc;
            geo.region = reg;
            geo.city = city;
            source = GeoResolutionSource::UidReuse;
        }
    }
    state.geo.db().record_resolution(source);

    let rec = VisitRecord {
        ts: now,
        day,
        site: site.to_string(),
        country: geo.country,
        region: geo.region,
        city: geo.city,
        uid,
    };

    if let Err(err) = state.store.record_visit(&rec) {
        tracing::error!(error = %err, "failed to record visit");
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": "storage_error" })),
        );
    }

    state.metrics.visits_recorded.fetch_add(1, Ordering::Relaxed);
    (StatusCode::OK, Json(serde_json::json!({ "ok": true })))
}

async fn handle_get_visitors(
    State(state): State<AppState>,
    Query(q): Query<SiteQuery>,
) -> impl IntoResponse {
    state.metrics.visitor_queries.fetch_add(1, Ordering::Relaxed);
    let now = Utc::now().timestamp();
    let exclude_unknown = matches!(
        q.exclude_unknown.as_deref().map(str::trim),
        Some("1" | "true" | "yes")
    );
    match state
        .store
        .get_visitors(q.site.as_deref(), exclude_unknown, state.config.timezone, now)
    {
        Ok(payload) => (StatusCode::OK, Json(serde_json::to_value(payload).unwrap())),
        Err(err) => {
            tracing::error!(error = %err, "failed to query visitors");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "ok": false, "error": "query_failed" })),
            )
        }
    }
}

#[derive(Deserialize, Default)]
struct LiveQuery {
    sid: Option<String>,
}

async fn handle_live(
    State(state): State<AppState>,
    Query(q): Query<LiveQuery>,
) -> impl IntoResponse {
    let (online, others) = state.guards.heartbeat_presence(q.sid.as_deref());
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "online": online,
            "others": others
        })),
    )
}

#[derive(Deserialize, Default)]
struct ExportQuery {
    site: Option<String>,
    limit: Option<i64>,
}

async fn handle_export(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ExportQuery>,
) -> impl IntoResponse {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "ok": false, "error": "unauthorized" })),
        );
    }
    match state.store.export_visits(q.site.as_deref(), q.limit.unwrap_or(10_000)) {
        Ok(rows) => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "count": rows.len(), "visits": rows })),
        ),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": err })),
        ),
    }
}

#[derive(Deserialize)]
struct ImportPayload {
    visits: Vec<VisitRecord>,
}

async fn handle_import(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(payload): Json<ImportPayload>,
) -> impl IntoResponse {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "ok": false, "error": "unauthorized" })),
        );
    }
    match state.store.import_visits(&payload.visits) {
        Ok(n) => (
            StatusCode::OK,
            Json(serde_json::json!({ "ok": true, "imported": n })),
        ),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "ok": false, "error": err })),
        ),
    }
}

async fn handle_metrics(State(state): State<AppState>) -> impl IntoResponse {
    let m = &state.metrics;
    let d = state.geo.db().diagnostics_snapshot();
    let body = format!(
        "# TYPE falcon_reach_visits_recorded_total counter\n\
         falcon_reach_visits_recorded_total {}\n\
         # TYPE falcon_reach_visits_skipped_bot_total counter\n\
         falcon_reach_visits_skipped_bot_total {}\n\
         # TYPE falcon_reach_visits_skipped_private_ip_total counter\n\
         falcon_reach_visits_skipped_private_ip_total {}\n\
         # TYPE falcon_reach_visits_deduped_total counter\n\
         falcon_reach_visits_deduped_total {}\n\
         # TYPE falcon_reach_visits_rate_limited_total counter\n\
         falcon_reach_visits_rate_limited_total {}\n\
         # TYPE falcon_reach_visitor_queries_total counter\n\
         falcon_reach_visitor_queries_total {}\n\
         # TYPE falcon_reach_geo_resolved_total counter\n\
         falcon_reach_geo_resolved_total{{source=\"edge\"}} {}\n\
         falcon_reach_geo_resolved_total{{source=\"mmdb\"}} {}\n\
         falcon_reach_geo_resolved_total{{source=\"tor_list\"}} {}\n\
         falcon_reach_geo_resolved_total{{source=\"ipapi\"}} {}\n\
         falcon_reach_geo_resolved_total{{source=\"secondary\"}} {}\n\
         falcon_reach_geo_resolved_total{{source=\"uid_reuse\"}} {}\n\
         # TYPE falcon_reach_geo_unknown_total counter\n\
         falcon_reach_geo_unknown_total{{reason=\"private_ip\"}} {}\n\
         falcon_reach_geo_unknown_total{{reason=\"untrusted_proxy\"}} {}\n\
         falcon_reach_geo_unknown_total{{reason=\"rate_limited\"}} {}\n\
         falcon_reach_geo_unknown_total{{reason=\"lookup_miss\"}} {}\n",
        m.visits_recorded.load(Ordering::Relaxed),
        m.visits_skipped_bot.load(Ordering::Relaxed),
        m.visits_skipped_private_ip.load(Ordering::Relaxed),
        m.visits_deduped.load(Ordering::Relaxed),
        m.visits_rate_limited.load(Ordering::Relaxed),
        m.visitor_queries.load(Ordering::Relaxed),
        d.resolved_edge,
        d.resolved_mmdb,
        d.resolved_tor_list,
        d.resolved_ipapi,
        d.resolved_secondary,
        d.resolved_uid_reuse,
        d.unknown_private_ip,
        d.unknown_untrusted_proxy,
        d.unknown_rate_limited,
        d.unknown_lookup_miss,
    );
    (
        StatusCode::OK,
        [(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
        body,
    )
}

fn is_admin_authorized(headers: &HeaderMap, expected_token: Option<&str>) -> bool {
    let Some(expected) = expected_token.filter(|t| !t.is_empty()) else {
        return false;
    };
    let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(provided) = auth.strip_prefix("Bearer ").map(str::trim) else {
        return false;
    };
    let a = provided.as_bytes();
    let b = expected.as_bytes();
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyBody {
    #[serde(default)]
    r#ref: String,
    force: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportFailureBody {
    #[serde(default)]
    commit_sha: String,
    #[serde(default)]
    reason: String,
}

#[derive(Debug, Deserialize)]
struct WorkflowRunEvent {
    #[serde(default)]
    action: String,
    workflow_run: Option<WorkflowRunInfo>,
}

#[derive(Debug, Deserialize)]
struct WorkflowRunInfo {
    #[serde(default)]
    conclusion: String,
}

async fn handle_runtime_manifest(State(state): State<AppState>) -> Response {
    let st = state.updater.status().await;
    let short = &st.active_sha[..st.active_sha.len().min(8)];
    let (js_url, css_url) = if !st.active_sha.is_empty() {
        (
            format!("/falcon-reach-runtime/{}/falcon-reach-runtime.js", st.active_sha),
            format!("/falcon-reach-runtime/{}/falcon-reach-runtime.css", st.active_sha),
        )
    } else {
        (String::new(), String::new())
    };
    let mut payload = serde_json::json!({
        "active": !st.active_sha.is_empty(),
        "version": st.active_version,
        "commitSha": st.active_sha,
        "shortSha": short,
        "unknownDisplay": st.policy.unknown_display,
        "updatedAt": st.last_update_at,
        "assets": {
            "js": js_url,
            "css": css_url,
        },
        "sha256": {
            "js": st.active_js_sha256,
            "css": st.active_css_sha256,
        },
    });
    if !st.active_sha.is_empty() {
        payload["jsUrl"] = serde_json::json!(js_url);
        payload["cssUrl"] = serde_json::json!(css_url);
    }
    (
        StatusCode::OK,
        [(CACHE_CONTROL, "no-store")],
        Json(payload),
    )
        .into_response()
}

async fn handle_runtime_report_failure(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ReportFailureBody>,
) -> Response {
    let client_key = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("client");
    let res = state
        .updater
        .report_client_failure(&body.commit_sha, &body.reason, client_key)
        .await;
    (StatusCode::OK, Json(res)).into_response()
}

async fn handle_runtime_asset(
    State(state): State<AppState>,
    AxumPath((sha, file)): AxumPath<(String, String)>,
) -> Response {
    let sha_lower = sha.to_ascii_lowercase();
    if !is_valid_hex_sha(&sha_lower) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let content_type = match file.as_str() {
        "falcon-reach-runtime.js" => "application/javascript; charset=utf-8",
        "falcon-reach-runtime.css" => "text/css; charset=utf-8",
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    let disk_path = state.updater.base_dir().join("releases").join(sha_lower).join(file);
    let Ok(bytes) = fs::read(disk_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, content_type),
            (CACHE_CONTROL, "public, max-age=31536000, immutable"),
        ],
        bytes,
    )
        .into_response()
}

async fn handle_github_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if state.updater.webhook_secret().is_empty() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "webhook secret not configured"})),
        )
            .into_response();
    }
    let sig = headers
        .get("X-Hub-Signature-256")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !verify_webhook_signature(state.updater.webhook_secret(), &body, sig) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "invalid signature"})),
        )
            .into_response();
    }

    let evt = headers
        .get("X-GitHub-Event")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if evt == "ping" {
        return (StatusCode::OK, Json(serde_json::json!({"ok": true, "event": "ping"}))).into_response();
    }
    if evt != "push" && evt != "release" && evt != "workflow_run" {
        return (StatusCode::OK, Json(serde_json::json!({"ok": true, "ignored": evt}))).into_response();
    }
    if evt == "workflow_run" {
        if let Ok(wr) = serde_json::from_slice::<WorkflowRunEvent>(&body) {
            let conclusion = wr.workflow_run.map(|w| w.conclusion).unwrap_or_default();
            if wr.action != "completed" || conclusion != "success" {
                return (
                    StatusCode::OK,
                    Json(serde_json::json!({"ok": true, "ignored": "workflow_run not completed/success"})),
                )
                    .into_response();
            }
        }
    }

    match state.updater.check_or_apply("webhook", false, "").await {
        Ok(res) => {
            if evt == "push" && !res["applied"].as_bool().unwrap_or(false) {
                let updater = state.updater.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(45)).await;
                    let _ = updater.check_or_apply("webhook", false, "").await;
                });
            }
            (StatusCode::OK, Json(res)).into_response()
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({"error": err})),
        )
            .into_response(),
    }
}

async fn handle_admin_updater_status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "unauthorized"}))).into_response();
    }
    let st = state.updater.status().await;
    (StatusCode::OK, Json(serde_json::json!({"ok": true, "status": st}))).into_response()
}

async fn handle_admin_updater_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(policy): Json<Policy>,
) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "unauthorized"}))).into_response();
    }
    let norm = state.updater.set_policy(policy).await;
    (StatusCode::OK, Json(serde_json::json!({"ok": true, "policy": norm}))).into_response()
}

async fn handle_admin_updater_check(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "unauthorized"}))).into_response();
    }
    match state.updater.check_or_apply("manual", false, "").await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": err}))).into_response(),
    }
}

async fn handle_admin_updater_apply(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<ApplyBody>>,
) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "unauthorized"}))).into_response();
    }
    let (target_ref, force) = match body {
        Some(Json(b)) => (b.r#ref.trim().to_string(), b.force.unwrap_or(true)),
        None => (String::new(), true),
    };
    match state.updater.check_or_apply("manual", force, &target_ref).await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": err}))).into_response(),
    }
}

async fn handle_admin_updater_rollback(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "unauthorized"}))).into_response();
    }
    match state.updater.rollback().await {
        Ok(res) => (StatusCode::OK, Json(res)).into_response(),
        Err(err) => (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": err}))).into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct GeoLookupBody {
    ip: String,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BackfillBody {
    site: Option<String>,
    prune_remaining: Option<bool>,
}

async fn handle_admin_geoip_status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "unauthorized"})),
        )
            .into_response();
    }
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "geoip": state.geo.db().status(),
            "diagnostics": state.geo.db().diagnostics_snapshot(),
        })),
    )
        .into_response()
}

async fn handle_admin_geoip_update(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "unauthorized"})),
        )
            .into_response();
    }
    match state.geo.db().update_now(true).await {
        Ok(st) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "geoip": st,
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({"error": err, "geoip": state.geo.db().status()})),
        )
            .into_response(),
    }
}

async fn handle_admin_geoip_lookup(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GeoLookupBody>,
) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "unauthorized"})),
        )
            .into_response();
    }
    let Ok(raw_ip) = body.ip.trim().parse::<IpAddr>() else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "invalid IP address"})),
        )
            .into_response();
    };
    let canon = canonicalize_ip(raw_ip);
    let canon_str = canon.to_string();
    let (geo, source) = state
        .geo
        .resolve_with_source(
            &canon_str,
            state.config.geoip_fallback,
            ResolvedGeo::default(),
            true,
            false,
        )
        .await;
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "ip": canon_str,
            "isPublic": is_public_ip(canon),
            "isPrivate": is_private_or_local_ip(canon),
            "isTor": state.geo.db().is_tor_exit(canon),
            "country": geo.country,
            "region": geo.region,
            "city": geo.city,
            "source": source.as_str(),
        })),
    )
        .into_response()
}

async fn handle_admin_backfill_unknowns(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<BackfillBody>>,
) -> Response {
    if !is_admin_authorized(&headers, state.config.admin_token.as_deref()) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"error": "unauthorized"})),
        )
            .into_response();
    }
    let (site, prune) = match body {
        Some(Json(b)) => (b.site, b.prune_remaining.unwrap_or(false)),
        None => (None, false),
    };
    match state.store.backfill_unknowns(site.as_deref(), prune) {
        Ok(report) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "backfilled": report.backfilled,
                "pruned": report.pruned,
                "remainingUnknowns": report.remaining_unknowns,
            })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": err})),
        )
            .into_response(),
    }
}
