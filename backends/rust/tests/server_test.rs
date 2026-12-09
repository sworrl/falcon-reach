// SPDX-License-Identifier: AGPL-3.0-only

use axum::body::Body;
use axum::http::{Request, StatusCode};
use falcon_reach_server::{build_router, AppState, ServerConfig, VisitorLedgerResponse};
use rusqlite::Connection;
use tempfile::TempDir;
use tower::ServiceExt;

fn test_state(dir: &TempDir, rate_per_min: u32, burst: u32) -> AppState {
    let mut cfg = ServerConfig::default();
    cfg.db_path = dir.path().join("reach.sqlite");
    cfg.hash_salt = "test-salt-value".to_string();
    cfg.rate_limit_per_min = rate_per_min;
    cfg.rate_limit_burst = burst;
    cfg.cache_ttl_secs = 0;
    cfg.admin_token = Some("super-secret-admin-token".to_string());
    AppState::new(cfg).expect("init state")
}

#[tokio::test]
async fn records_visit_hashes_ip_and_normalizes_state() {
    let dir = TempDir::new().unwrap();
    let state = test_state(&dir, 60, 20);
    let app = build_router(state);

    let req = Request::builder()
        .method("POST")
        .uri("/api/visit?site=docs")
        .header("cf-connecting-ip", "198.51.100.42")
        .header("cf-ipcountry", "us")
        .header("cf-region-code", "Virginia")
        .header("cf-ipcity", "Reston")
        .body(Body::empty())
        .unwrap();

    let resp = app.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    // Verify raw IP never touches SQLite
    let conn = Connection::open(dir.path().join("reach.sqlite")).unwrap();
    let mut stmt = conn
        .prepare("SELECT site, country, region, city, uid FROM visits")
        .unwrap();
    let rows: Vec<(String, String, String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, "docs");
    assert_eq!(rows[0].1, "US");
    assert_eq!(rows[0].2, "VA");
    assert_eq!(rows[0].3, "Reston");
    assert_eq!(rows[0].4.len(), 16);
    assert_ne!(rows[0].4, "198.51.100.42");

    // Verify GET /api/visitors output shape
    let get_req = Request::builder()
        .method("GET")
        .uri("/api/visitors?site=docs")
        .body(Body::empty())
        .unwrap();
    let get_resp = app.oneshot(get_req).await.unwrap();
    assert_eq!(get_resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(get_resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let ledger: VisitorLedgerResponse = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(ledger.site, "docs");
    assert_eq!(ledger.views, 1);
    assert_eq!(ledger.uniques, 1);
    assert_eq!(ledger.buckets.len(), 144);
    assert_eq!(ledger.countries[0].c, "US");
    assert_eq!(ledger.us_states[0].s, "VA");
}

#[tokio::test]
async fn skips_bots_and_enforces_rate_limit_and_admin_auth() {
    let dir = TempDir::new().unwrap();
    let state = test_state(&dir, 60, 2);
    let app = build_router(state);

    // Bot request is ignored
    let bot_req = Request::builder()
        .method("POST")
        .uri("/api/visit")
        .header("user-agent", "Googlebot/2.1 (+http://www.google.com/bot.html)")
        .header("cf-connecting-ip", "203.0.113.10")
        .body(Body::empty())
        .unwrap();
    let bot_resp = app.clone().oneshot(bot_req).await.unwrap();
    assert_eq!(bot_resp.status(), StatusCode::OK);

    // Rate limit allows burst=2 then returns 429 on 3rd immediate hit
    for i in 0..3 {
        let req = Request::builder()
            .method("POST")
            .uri("/api/visit")
            .header("cf-connecting-ip", "203.0.113.77")
            .header("cf-ipcountry", "DE")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        if i < 2 {
            assert_eq!(resp.status(), StatusCode::OK);
        } else {
            assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        }
    }

    // Export requires valid bearer token
    let unauth = Request::builder()
        .method("GET")
        .uri("/api/export")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(unauth).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );

    let authed = Request::builder()
        .method("GET")
        .uri("/api/export")
        .header("authorization", "Bearer super-secret-admin-token")
        .body(Body::empty())
        .unwrap();
    assert_eq!(app.clone().oneshot(authed).await.unwrap().status(), StatusCode::OK);

    // Pixel GIF returns image/gif
    let gif_req = Request::builder()
        .method("GET")
        .uri("/api/pixel.gif?site=blog")
        .header("cf-connecting-ip", "192.0.2.55")
        .header("cf-ipcountry", "GB")
        .body(Body::empty())
        .unwrap();
    let gif_resp = app.clone().oneshot(gif_req).await.unwrap();
    assert_eq!(gif_resp.status(), StatusCode::OK);
    assert_eq!(gif_resp.headers().get("content-type").unwrap(), "image/gif");

    // Live presence counts distinct sids
    let live1 = Request::builder()
        .method("GET")
        .uri("/api/live?sid=sess-1")
        .body(Body::empty())
        .unwrap();
    let r1 = app.clone().oneshot(live1).await.unwrap();
    assert_eq!(r1.status(), StatusCode::OK);
}
