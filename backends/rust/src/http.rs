// SPDX-License-Identifier: AGPL-3.0-only

use crate::config::{GeoIpFallback, SaltMode, ServerConfig};
use crate::geo::{
    extract_client_ip, extract_edge_geo, hash_visitor_uid, is_bot_or_prefetch, GeoResolver,
    ResolvedGeo,
};
use crate::ratelimit::TrafficGuards;
use crate::store::{format_day, normalize_site_filter, VisitRecord, VisitStore};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use serde::Deserialize;
use std::net::{IpAddr, SocketAddr};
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
    metrics: Arc<MetricsCounters>,
}

impl AppState {
    pub fn new(config: ServerConfig) -> Result<Self, String> {
        let store = Arc::new(VisitStore::open(&config.db_path, config.cache_ttl_secs)?);
        let guards = Arc::new(TrafficGuards::new(
            config.rate_limit_per_min,
            config.rate_limit_burst,
            config.dedup_secs,
        ));
        Ok(Self {
            config,
            store,
            guards,
            geo: GeoResolver::new(),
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
        .layer(cors)
        .with_state(state.clone());

    if let Some(static_dir) = &state.config.static_dir {
        router = router.nest_service("/assets", ServeDir::new(static_dir));
    }

    router
}

fn build_cors(origins: &[String]) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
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

    let ip = extract_client_ip(headers, peer_ip, &state.config.trust_proxy_ips);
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

    let mut geo = if state.config.trust_edge_headers {
        extract_edge_geo(headers)
    } else {
        ResolvedGeo {
            country: "??".to_string(),
            region: String::new(),
            city: String::new(),
        }
    };

    if (geo.country == "??" || (geo.country == "US" && geo.region.is_empty()))
        && state.config.geoip_fallback == GeoIpFallback::IpApi
    {
        if let Some(looked) = state.geo.lookup_ip_api(&ip).await {
            if geo.country == "??" && !looked.country.is_empty() {
                geo.country = looked.country;
            }
            if geo.region.is_empty() && !looked.region.is_empty() {
                geo.region = looked.region;
            }
            if geo.city.is_empty() && !looked.city.is_empty() {
                geo.city = looked.city;
            }
        }
    }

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
    match state
        .store
        .get_visitors(q.site.as_deref(), state.config.timezone, now)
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
    let body = format!(
        "# TYPE falcon_reach_visits_recorded_total counter\n\
         falcon_reach_visits_recorded_total {}\n\
         # TYPE falcon_reach_visits_skipped_bot_total counter\n\
         falcon_reach_visits_skipped_bot_total {}\n\
         # TYPE falcon_reach_visits_deduped_total counter\n\
         falcon_reach_visits_deduped_total {}\n\
         # TYPE falcon_reach_visits_rate_limited_total counter\n\
         falcon_reach_visits_rate_limited_total {}\n\
         # TYPE falcon_reach_visitor_queries_total counter\n\
         falcon_reach_visitor_queries_total {}\n",
        m.visits_recorded.load(Ordering::Relaxed),
        m.visits_skipped_bot.load(Ordering::Relaxed),
        m.visits_deduped.load(Ordering::Relaxed),
        m.visits_rate_limited.load(Ordering::Relaxed),
        m.visitor_queries.load(Ordering::Relaxed),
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
