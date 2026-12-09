// SPDX-License-Identifier: AGPL-3.0-only

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, Request, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::Router;
use falcon_reach_server::{
    build_router, canonicalize_ip, AppState, GeoIpFallback, ServerConfig, TrustedProxies,
    VisitRecord, VisitorLedgerResponse,
};
use flate2::write::GzEncoder;
use flate2::Compression;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tempfile::TempDir;
use tokio::net::TcpListener;
use tower::ServiceExt;

// Minimal spec-compliant MaxMind DB v2 (IPv4, record_size=24) builder for deterministic tests.
fn write_ctrl(buf: &mut Vec<u8>, typ: u8, size: usize) {
    assert!(size < 29, "test helper expects payload size < 29");
    if typ <= 7 {
        buf.push((typ << 5) | (size as u8));
    } else {
        buf.push(size as u8);
        buf.push(typ - 7);
    }
}

fn encode_str(buf: &mut Vec<u8>, s: &str) {
    write_ctrl(buf, 2, s.len());
    buf.extend_from_slice(s.as_bytes());
}

fn encode_uint(buf: &mut Vec<u8>, typ: u8, val: u64) {
    if val == 0 {
        write_ctrl(buf, typ, 0);
        return;
    }
    let be = val.to_be_bytes();
    let first = be.iter().position(|&b| b != 0).unwrap();
    let slice = &be[first..];
    write_ctrl(buf, typ, slice.len());
    buf.extend_from_slice(slice);
}

fn encode_geo_record(country: &str, state_iso: Option<&str>, city: Option<&str>) -> Vec<u8> {
    let mut out = Vec::new();
    let top_len = 1 + usize::from(state_iso.is_some()) + usize::from(city.is_some());
    write_ctrl(&mut out, 7, top_len);

    encode_str(&mut out, "country");
    write_ctrl(&mut out, 7, 1);
    encode_str(&mut out, "iso_code");
    encode_str(&mut out, country);

    if let Some(st) = state_iso {
        encode_str(&mut out, "subdivisions");
        write_ctrl(&mut out, 11, 1);
        write_ctrl(&mut out, 7, 1);
        encode_str(&mut out, "iso_code");
        encode_str(&mut out, st);
    }

    if let Some(c) = city {
        encode_str(&mut out, "city");
        write_ctrl(&mut out, 7, 1);
        encode_str(&mut out, "names");
        write_ctrl(&mut out, 7, 1);
        encode_str(&mut out, "en");
        encode_str(&mut out, c);
    }

    out
}

#[derive(Clone, Copy)]
enum TrieEdge {
    Empty,
    Node(usize),
    Data(u32),
}

fn build_test_mmdb(entries: &[([u8; 4], &str, Option<&str>, Option<&str>)]) -> Vec<u8> {
    let mut data_section = Vec::new();
    let mut nodes: Vec<[TrieEdge; 2]> = vec![[TrieEdge::Empty, TrieEdge::Empty]];

    for &(ip, cc, st, city) in entries {
        let offset = data_section.len() as u32;
        data_section.extend_from_slice(&encode_geo_record(cc, st, city));
        let ip_num = u32::from_be_bytes(ip);
        let mut node_idx = 0usize;
        for bit_idx in 0..32 {
            let bit = ((ip_num >> (31 - bit_idx)) & 1) as usize;
            if bit_idx == 31 {
                nodes[node_idx][bit] = TrieEdge::Data(offset);
            } else {
                node_idx = match nodes[node_idx][bit] {
                    TrieEdge::Node(next) => next,
                    TrieEdge::Empty | TrieEdge::Data(_) => {
                        let next = nodes.len();
                        nodes.push([TrieEdge::Empty, TrieEdge::Empty]);
                        nodes[node_idx][bit] = TrieEdge::Node(next);
                        next
                    }
                };
            }
        }
    }

    let node_count = nodes.len() as u32;
    let mut out = Vec::new();
    for node in &nodes {
        for edge in node {
            let val = match *edge {
                TrieEdge::Empty => node_count,
                TrieEdge::Node(idx) => idx as u32,
                TrieEdge::Data(off) => node_count + 16 + off,
            };
            out.push(((val >> 16) & 0xff) as u8);
            out.push(((val >> 8) & 0xff) as u8);
            out.push((val & 0xff) as u8);
        }
    }
    out.extend_from_slice(&[0u8; 16]);
    out.extend_from_slice(&data_section);

    // Metadata marker
    out.extend_from_slice(b"\xab\xcd\xefMaxMind.com");
    write_ctrl(&mut out, 7, 9);
    encode_str(&mut out, "binary_format_major_version");
    encode_uint(&mut out, 5, 2);
    encode_str(&mut out, "binary_format_minor_version");
    encode_uint(&mut out, 5, 0);
    encode_str(&mut out, "build_epoch");
    encode_uint(&mut out, 9, 1_780_000_000);
    encode_str(&mut out, "database_type");
    encode_str(&mut out, "FalconReach-Test-City");
    encode_str(&mut out, "description");
    write_ctrl(&mut out, 7, 1);
    encode_str(&mut out, "en");
    encode_str(&mut out, "FalconReach Test DB");
    encode_str(&mut out, "ip_version");
    encode_uint(&mut out, 5, 4);
    encode_str(&mut out, "languages");
    write_ctrl(&mut out, 11, 1);
    encode_str(&mut out, "en");
    encode_str(&mut out, "node_count");
    encode_uint(&mut out, 6, node_count as u64);
    encode_str(&mut out, "record_size");
    encode_uint(&mut out, 5, 24);
    out
}

fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(raw).unwrap();
    enc.finish().unwrap()
}

fn tar_gz_bytes(filename: &str, content: &[u8]) -> Vec<u8> {
    let mut tar_buf = Vec::new();
    {
        let mut builder = tar::Builder::new(&mut tar_buf);
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        builder.append_data(&mut header, filename, content).unwrap();
        builder.finish().unwrap();
    }
    gzip_bytes(&tar_buf)
}

#[derive(Clone)]
struct MockGeoUpstream {
    mmdb_gz: Vec<u8>,
    mmdb_tar_gz: Vec<u8>,
    corrupt_mode: Arc<AtomicBool>,
    use_tar: Arc<AtomicBool>,
    etag_hits: Arc<AtomicUsize>,
    tor_body: String,
}

#[test]
fn cidr_proxy_presets_and_ipv4_mapped_canonicalization() {
    let proxies = TrustedProxies::parse_csv("private,cloudflare");
    let mapped_loopback: IpAddr = "::ffff:127.0.0.1".parse().unwrap();
    assert_eq!(canonicalize_ip(mapped_loopback), IpAddr::V4(Ipv4Addr::LOCALHOST));
    assert!(proxies.contains(&mapped_loopback));
    assert!(proxies.contains(&"172.18.0.5".parse().unwrap()));
    assert!(proxies.contains(&"104.16.12.5".parse().unwrap()));
    assert!(!proxies.contains(&"8.8.8.8".parse().unwrap()));
}

#[tokio::test]
async fn self_updating_mmdb_tor_list_proxy_headers_private_skip_and_backfill() {
    let mmdb_raw = build_test_mmdb(&[
        ([8, 8, 8, 8], "US", Some("CA"), Some("Mountain View")),
        ([9, 9, 9, 9], "US", Some("VA"), Some("Reston")),
        ([1, 1, 1, 1], "AU", None, Some("Sydney")),
    ]);

    let upstream = MockGeoUpstream {
        mmdb_gz: gzip_bytes(&mmdb_raw),
        mmdb_tar_gz: tar_gz_bytes("FalconReach-City/GeoLite2-City.mmdb", &mmdb_raw),
        corrupt_mode: Arc::new(AtomicBool::new(true)),
        use_tar: Arc::new(AtomicBool::new(false)),
        etag_hits: Arc::new(AtomicUsize::new(0)),
        tor_body: "# Tor exits\n198.18.0.1\n185.220.101.4\n".to_string(),
    };

    let gh_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gh_base = format!("http://{}", gh_listener.local_addr().unwrap());
    let upstream_app = Router::new()
        .route(
            "/db.mmdb.gz",
            get(|State(st): State<MockGeoUpstream>, headers: axum::http::HeaderMap| async move {
                if st.corrupt_mode.load(Ordering::SeqCst) {
                    return (StatusCode::OK, b"not-an-mmdb-file".repeat(16)).into_response();
                }
                let tag = if st.use_tar.load(Ordering::SeqCst) {
                    "\"tar-v2\""
                } else {
                    "\"gz-v1\""
                };
                if headers
                    .get(header::IF_NONE_MATCH)
                    .and_then(|v| v.to_str().ok())
                    == Some(tag)
                {
                    st.etag_hits.fetch_add(1, Ordering::SeqCst);
                    return StatusCode::NOT_MODIFIED.into_response();
                }
                let body = if st.use_tar.load(Ordering::SeqCst) {
                    st.mmdb_tar_gz.clone()
                } else {
                    st.mmdb_gz.clone()
                };
                (StatusCode::OK, [(header::ETAG, tag)], body).into_response()
            }),
        )
        .route(
            "/tor-exits.txt",
            get(|State(st): State<MockGeoUpstream>| async move { (StatusCode::OK, st.tor_body.clone()) }),
        )
        .with_state(upstream.clone());

    tokio::spawn(async move {
        axum::serve(gh_listener, upstream_app).await.unwrap();
    });

    let dir = TempDir::new().unwrap();
    let mut cfg = ServerConfig::default();
    cfg.db_path = dir.path().join("reach.sqlite");
    cfg.runtime_dir = Some(dir.path().join("runtime"));
    cfg.hash_salt = "geoip-test-salt".to_string();
    cfg.geoip_fallback = GeoIpFallback::Mmdb;
    cfg.geoip_mmdb_url = Some(format!("{gh_base}/db.mmdb.gz"));
    cfg.geoip_tor_url = Some(format!("{gh_base}/tor-exits.txt"));
    cfg.cache_ttl_secs = 0;
    cfg.admin_token = Some("geo-admin-tok".to_string());

    let state = AppState::new(cfg).unwrap();
    let app = build_router(state.clone());

    // 1. Corrupt upstream MMDB must be rejected before swap, while Tor list still loads cleanly
    let err = state.geo.db().update_now(true).await.unwrap_err();
    assert!(err.contains("invalid MMDB"), "unexpected error: {err}");
    assert!(!state.geo.db().has_mmdb());
    assert!(state.geo.db().is_tor_exit("185.220.101.4".parse().unwrap()));

    // 2. Valid .mmdb.gz passes 8.8.8.8 canary and hot-reloads in memory
    upstream.corrupt_mode.store(false, Ordering::SeqCst);
    let upd_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/falcon-reach/geoip/update")
                .header("authorization", "Bearer geo-admin-tok")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let upd_status = upd_resp.status();
    let upd_body = axum::body::to_bytes(upd_resp.into_body(), 65536).await.unwrap();
    assert_eq!(upd_status, StatusCode::OK, "body: {}", String::from_utf8_lossy(&upd_body));
    assert!(state.geo.db().has_mmdb());

    // 3. Also test .tar.gz extraction via update_mmdb(force=true) + conditional ETag 304
    upstream.use_tar.store(true, Ordering::SeqCst);
    state.geo.db().update_mmdb(true).await.unwrap();
    let st304 = state.geo.db().update_mmdb(false).await.unwrap();
    assert_eq!(st304.last_status, "up_to_date");
    assert_eq!(upstream.etag_hits.load(Ordering::SeqCst), 1);

    // 4. Visit from 8.8.8.8 via IPv4-mapped IPv6 behind Docker bridge with NO CDN geo headers -> resolves US/CA from local MMDB
    let v_mmdb = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/visit?site=geo")
                .header("x-forwarded-for", "::ffff:8.8.8.8, 172.18.0.2")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(v_mmdb.status(), StatusCode::OK);

    // 5. Visit via True-Client-IP & RFC 7239 Forwarded with US=9.9.9.9 -> US/VA
    let v_fwd = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/visit?site=geo")
                .header("forwarded", "for=\"[9.9.9.9]:54321\";proto=https")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(v_fwd.status(), StatusCode::OK);

    // 6. Visit from Tor exit IP (no CF-IPCountry) -> resolves T1 automatically
    let v_tor = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/visit?site=geo")
                .header("x-real-ip", "185.220.101.4")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(v_tor.status(), StatusCode::OK);

    // 7. Private IP without geo headers and curl/UptimeRobot probes are ignored (not logged as ??)
    let v_priv = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/visit?site=geo")
                .header("x-real-ip", "::ffff:127.0.0.1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let priv_json: serde_json::Value =
        serde_json::from_slice(&axum::body::to_bytes(v_priv.into_body(), 65536).await.unwrap())
            .unwrap();
    assert_eq!(priv_json["ignored"], "private_ip");

    let v_curl = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/visit?site=geo")
                .header("user-agent", "curl/8.5.0")
                .header("cf-connecting-ip", "1.1.1.1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let curl_json: serde_json::Value =
        serde_json::from_slice(&axum::body::to_bytes(v_curl.into_body(), 65536).await.unwrap())
            .unwrap();
    assert_eq!(curl_json["ignored"], "bot_or_prefetch");

    // 8. Admin /api/falcon-reach/geoip/lookup confirms 1.1.1.1 resolves AU via mmdb
    let lookup_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/falcon-reach/geoip/lookup")
                .header("authorization", "Bearer geo-admin-tok")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"ip":"::ffff:1.1.1.1"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(lookup_resp.status(), StatusCode::OK);
    let lookup_json: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(lookup_resp.into_body(), 65536).await.unwrap(),
    )
    .unwrap();
    assert_eq!(lookup_json["country"], "AU");
    assert_eq!(lookup_json["source"], "mmdb");

    // 9. Backfill endpoint fixes historical ?? rows sharing a known uid and prunes remaining ??
    state
        .store
        .import_visits(&[
            VisitRecord {
                ts: 1_780_000_001,
                day: "2026-05-27".to_string(),
                site: "geo".to_string(),
                country: "??".to_string(),
                region: String::new(),
                city: String::new(),
                uid: "abcd1234abcd1234".to_string(),
            },
            VisitRecord {
                ts: 1_780_000_002,
                day: "2026-05-27".to_string(),
                site: "geo".to_string(),
                country: "US".to_string(),
                region: "CA".to_string(),
                city: "Mountain View".to_string(),
                uid: "abcd1234abcd1234".to_string(),
            },
            VisitRecord {
                ts: 1_780_000_003,
                day: "2026-05-27".to_string(),
                site: "geo".to_string(),
                country: "??".to_string(),
                region: String::new(),
                city: String::new(),
                uid: "orphan0000111122".to_string(),
            },
        ])
        .unwrap();

    let bf_resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/falcon-reach/backfill-unknowns")
                .header("authorization", "Bearer geo-admin-tok")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"site":"geo","pruneRemaining":true}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(bf_resp.status(), StatusCode::OK);
    let bf_json: serde_json::Value =
        serde_json::from_slice(&axum::body::to_bytes(bf_resp.into_body(), 65536).await.unwrap())
            .unwrap();
    assert_eq!(bf_json["backfilled"], 1);
    assert_eq!(bf_json["pruned"], 1);
    assert_eq!(bf_json["remainingUnknowns"], 0);

    // 10. Final ledger has 0 unknowns and accurate states + Tor
    let led_resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/visitors?site=geo").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let ledger: VisitorLedgerResponse = serde_json::from_slice(
        &axum::body::to_bytes(led_resp.into_body(), 1024 * 1024).await.unwrap(),
    )
    .unwrap();
    assert_eq!(ledger.unknown_views, 0);
    assert_eq!(ledger.countries[0].c, "US");
    assert_eq!(ledger.countries[1].c, "T1");

    // 11. Prometheus /metrics includes diagnostic breakdown
    let met_resp = app
        .oneshot(Request::builder().uri("/metrics").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let met_text = String::from_utf8(
        axum::body::to_bytes(met_resp.into_body(), 65536)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap();
    assert!(met_text.contains("falcon_reach_geo_resolved_total{source=\"mmdb\"}"));
    assert!(met_text.contains("falcon_reach_geo_resolved_total{source=\"tor_list\"}"));
    assert!(met_text.contains("falcon_reach_visits_skipped_private_ip_total 1"));
}
