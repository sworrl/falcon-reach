// SPDX-License-Identifier: AGPL-3.0-only

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use chrono::{TimeZone, Utc};
use falcon_reach_server::{
    build_router, evaluate_decision, is_within_maintenance_window, sha256_hex, AppState,
    GeoIpFallback, MaintenanceWindow, Manifest, Policy, RuntimeUpdater, ServerConfig,
    UpdaterConfig,
};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use tempfile::TempDir;
use tokio::net::TcpListener;

#[derive(Clone)]
struct MockGhState {
    base_url: String,
    active_release: Arc<AtomicU8>,
    tamper_sha: Arc<AtomicBool>,
    omit_sha: Arc<AtomicBool>,
    saw_etag: Arc<AtomicBool>,
    js_v1: Vec<u8>,
    css_v1: Vec<u8>,
    js_v2: Vec<u8>,
    css_v2: Vec<u8>,
}

#[test]
fn policy_modes_and_maintenance_windows() {
    let mut p = Policy::default();
    p.mode = "auto-minor".to_string();
    let patch_remote = Manifest {
        version: "1.1.1".to_string(),
        commit_sha: "bbbb1111cccc2222".to_string(),
        ..Manifest::default()
    };
    let major_remote = Manifest {
        version: "2.0.0".to_string(),
        commit_sha: "dddd3333eeee4444".to_string(),
        ..Manifest::default()
    };

    let d_patch =
        evaluate_decision(&p, "1.1.0", "aaaa000011112222", &patch_remote, "v1.1.1", Utc::now());
    assert!(d_patch.should_apply);

    let d_major =
        evaluate_decision(&p, "1.1.0", "aaaa000011112222", &major_remote, "v2.0.0", Utc::now());
    assert!(!d_major.should_apply && d_major.has_update);

    p.maintenance_window = MaintenanceWindow {
        enabled: true,
        start_hour_utc: 2,
        end_hour_utc: 5,
        days_of_week: vec![0, 1, 2, 3, 4, 5, 6],
    };
    let outside = Utc.with_ymd_and_hms(2026, 12, 8, 15, 0, 0).unwrap();
    assert!(!is_within_maintenance_window(&p.maintenance_window, outside));
    let d_def = evaluate_decision(&p, "1.1.0", "aaaa000011112222", &patch_remote, "v1.1.1", outside);
    assert!(!d_def.should_apply && d_def.has_update);
}

#[tokio::test]
async fn end_to_end_pull_verify_webhook_rollback_and_http() {
    let js_v1 = "console.log('frx-rust-v1');".repeat(12).into_bytes();
    let css_v1 = ".frx-chip{color:#fff;}".repeat(4).into_bytes();
    let js_v2 = "console.log('frx-rust-v2');".repeat(12).into_bytes();
    let css_v2 = ".frx-chip{color:#f59e0b;}".repeat(4).into_bytes();

    let gh_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gh_addr = gh_listener.local_addr().unwrap();
    let gh_base = format!("http://{gh_addr}");

    let mock_state = MockGhState {
        base_url: gh_base.clone(),
        active_release: Arc::new(AtomicU8::new(1)),
        tamper_sha: Arc::new(AtomicBool::new(false)),
        omit_sha: Arc::new(AtomicBool::new(false)),
        saw_etag: Arc::new(AtomicBool::new(false)),
        js_v1: js_v1.clone(),
        css_v1: css_v1.clone(),
        js_v2: js_v2.clone(),
        css_v2: css_v2.clone(),
    };

    let gh_app = Router::new()
        .route(
            "/repos/sworrl/falcon-reach/releases/tags/latest-runtime",
            get(|State(st): State<MockGhState>, headers: HeaderMap| async move {
                let rel = st.active_release.load(Ordering::SeqCst);
                let etag = format!("\"frx-rust-etag-v{rel}\"");
                if headers
                    .get(header::IF_NONE_MATCH)
                    .and_then(|v| v.to_str().ok())
                    == Some(etag.as_str())
                {
                    st.saw_etag.store(true, Ordering::SeqCst);
                    return StatusCode::NOT_MODIFIED.into_response();
                }
                (
                    StatusCode::OK,
                    [(header::ETAG, etag)],
                    Json(serde_json::json!({
                        "tag_name": "latest-runtime",
                        "assets": [
                            {"name": "manifest.json", "url": format!("{}/assets/manifest.json", st.base_url)},
                            {"name": "falcon-reach-runtime.js", "url": format!("{}/assets/falcon-reach-runtime.js", st.base_url)},
                            {"name": "falcon-reach-runtime.css", "url": format!("{}/assets/falcon-reach-runtime.css", st.base_url)}
                        ]
                    })),
                )
                    .into_response()
            }),
        )
        .route(
            "/assets/manifest.json",
            get(|State(st): State<MockGhState>| async move {
                let rel = st.active_release.load(Ordering::SeqCst);
                let (ver, sha, short, js_h, css_h) = if rel == 1 {
                    (
                        "1.1.0",
                        "aaaa1111bbbb2222cccc3333",
                        "aaaa1111",
                        sha256_hex(&st.js_v1),
                        sha256_hex(&st.css_v1),
                    )
                } else {
                    (
                        "1.2.0",
                        "dddd4444eeee5555ffff6666",
                        "dddd4444",
                        sha256_hex(&st.js_v2),
                        sha256_hex(&st.css_v2),
                    )
                };
                let (final_js_h, final_css_h) = if st.omit_sha.load(Ordering::SeqCst) {
                    (String::new(), String::new())
                } else if st.tamper_sha.load(Ordering::SeqCst) {
                    ("0".repeat(64), css_h)
                } else {
                    (js_h, css_h)
                };
                Json(serde_json::json!({
                    "version": ver,
                    "commitSha": sha,
                    "shortSha": short,
                    "sha256": { "js": final_js_h, "css": final_css_h }
                }))
            }),
        )
        .route(
            "/assets/falcon-reach-runtime.js",
            get(|State(st): State<MockGhState>| async move {
                if st.active_release.load(Ordering::SeqCst) == 1 {
                    (StatusCode::OK, st.js_v1.clone())
                } else {
                    (StatusCode::OK, st.js_v2.clone())
                }
            }),
        )
        .route(
            "/assets/falcon-reach-runtime.css",
            get(|State(st): State<MockGhState>| async move {
                if st.active_release.load(Ordering::SeqCst) == 1 {
                    (StatusCode::OK, st.css_v1.clone())
                } else {
                    (StatusCode::OK, st.css_v2.clone())
                }
            }),
        )
        .with_state(mock_state.clone());

    tokio::spawn(async move {
        axum::serve(gh_listener, gh_app).await.unwrap();
    });

    let dir = TempDir::new().unwrap();

    // Standalone updater verifies tampered / missing SHA rejection cleanly
    let direct_updater = RuntimeUpdater::new(UpdaterConfig {
        data_dir: dir.path().join("direct-runtime"),
        github_api_base: Some(gh_base.clone()),
        webhook_secret: Some("rust-secret-123".to_string()),
        failure_threshold: Some(2),
        ..UpdaterConfig::default()
    })
    .unwrap();

    mock_state.tamper_sha.store(true, Ordering::SeqCst);
    let err = direct_updater.check_or_apply("manual", true, "").await.unwrap_err();
    assert!(err.contains("SHA-256 mismatch"), "unexpected error: {err}");
    mock_state.tamper_sha.store(false, Ordering::SeqCst);

    mock_state.omit_sha.store(true, Ordering::SeqCst);
    let err_empty = direct_updater.check_or_apply("manual", true, "").await.unwrap_err();
    assert!(err_empty.contains("missing required sha256"), "unexpected error: {err_empty}");
    mock_state.omit_sha.store(false, Ordering::SeqCst);

    // Full server router exposes runtime manifest, webhook, and admin routes alongside ledger API
    let mut cfg = ServerConfig::default();
    cfg.db_path = dir.path().join("reach.sqlite");
    cfg.runtime_dir = Some(dir.path().join("srv-runtime"));
    cfg.hash_salt = "test-salt".to_string();
    cfg.geoip_fallback = GeoIpFallback::None;
    cfg.github_api_url = Some(gh_base.clone());
    cfg.webhook_secret = Some("rust-secret-123".to_string());
    cfg.admin_token = Some("rust-admin-tok".to_string());

    let app_state = AppState::new(cfg).unwrap();
    let app_updater = app_state.updater.clone();
    let app_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let app_base = format!("http://{}", app_listener.local_addr().unwrap());
    let router = build_router(app_state);
    tokio::spawn(async move {
        axum::serve(app_listener, router).await.unwrap();
    });

    let wh_body = br#"{"action":"completed","workflow_run":{"conclusion":"success"}}"#;
    let mut mac = Hmac::<Sha256>::new_from_slice(b"rust-secret-123").unwrap();
    mac.update(wh_body);
    let sig = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));

    let http = reqwest::Client::new();
    let wh_resp = http
        .post(format!("{app_base}/webhooks/falcon-reach"))
        .header("X-GitHub-Event", "workflow_run")
        .header("X-Hub-Signature-256", sig)
        .body(wh_body.as_slice())
        .send()
        .await
        .unwrap();
    assert_eq!(wh_resp.status(), reqwest::StatusCode::OK);

    // Repeat poll hits ETag 304 Not Modified
    let r304 = app_updater.check_or_apply("poll", false, "").await.unwrap();
    assert_eq!(r304["applied"], false);
    assert!(mock_state.saw_etag.load(Ordering::SeqCst));

    // Upgrade to v2 and confirm unified manifest + immutable JS endpoint
    mock_state.active_release.store(2, Ordering::SeqCst);
    app_updater.check_or_apply("poll", false, "").await.unwrap();
    let st = app_updater.status().await;
    assert_eq!(st.active_version, "1.2.0");
    assert_eq!(st.previous_version, "1.1.0");

    let manifest_json: serde_json::Value = http
        .get(format!("{app_base}/falcon-reach-runtime/manifest.json"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(manifest_json["version"], "1.2.0");
    assert_eq!(manifest_json["unknownDisplay"], "trailing");
    assert!(manifest_json["assets"]["js"]
        .as_str()
        .unwrap()
        .contains("dddd4444eeee5555ffff6666"));
    let js_url = manifest_json["jsUrl"].as_str().unwrap();
    let js_resp = http.get(format!("{app_base}{js_url}")).send().await.unwrap();
    assert_eq!(js_resp.status(), reqwest::StatusCode::OK);
    assert!(js_resp.text().await.unwrap().contains("frx-rust-v2"));

    // 3 client failure beacons (default threshold 3) trigger auto-rollback + quarantine of v2
    for ip in ["10.0.0.1", "10.0.0.2", "10.0.0.3"] {
        let fb = http
            .post(format!("{app_base}/falcon-reach-runtime/report-failure"))
            .header("x-forwarded-for", ip)
            .json(&serde_json::json!({
                "commitSha": "dddd4444eeee5555ffff6666",
                "reason": "smoke check failed"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(fb.status(), reqwest::StatusCode::OK);
    }
    let st_after_rb = app_updater.status().await;
    assert_eq!(st_after_rb.active_version, "1.1.0");
    assert!(st_after_rb
        .quarantined_shas
        .iter()
        .any(|s| s == "dddd4444eeee5555ffff6666"));

    // Restarted updater skips quarantined SHA
    let restarted = RuntimeUpdater::new(UpdaterConfig {
        data_dir: dir.path().join("srv-runtime"),
        github_api_base: Some(mock_state.base_url.clone()),
        webhook_secret: Some("rust-secret-123".to_string()),
        ..UpdaterConfig::default()
    })
    .unwrap();
    let skip_res = restarted.check_or_apply("poll", false, "").await.unwrap();
    assert_eq!(skip_res["applied"], false);
    assert!(skip_res["reason"].as_str().unwrap().contains("quarantined"));

    // Force apply via admin endpoint re-activates v2, then manual rollback returns to v1
    let apply_resp = http
        .post(format!("{app_base}/api/falcon-reach/apply"))
        .bearer_auth("rust-admin-tok")
        .json(&serde_json::json!({"force": true}))
        .send()
        .await
        .unwrap();
    assert_eq!(apply_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(app_updater.status().await.active_version, "1.2.0");

    let rb_resp = http
        .post(format!("{app_base}/api/falcon-reach/rollback"))
        .bearer_auth("rust-admin-tok")
        .send()
        .await
        .unwrap();
    assert_eq!(rb_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(app_updater.status().await.active_version, "1.1.0");
}
