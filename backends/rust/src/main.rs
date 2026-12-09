// SPDX-License-Identifier: AGPL-3.0-only

use falcon_reach_server::{build_router, AppState, ServerConfig};
use std::net::SocketAddr;
use tokio::net::TcpListener;
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")))
        .init();

    let config = ServerConfig::from_env().expect("invalid FalconReach configuration");
    let listen_addr = config.listen_addr.clone();
    let db_path = config.db_path.display().to_string();

    let state = AppState::new(config).expect("failed to initialize FalconReach state");
    let _poller = state.updater.clone().spawn_poller();
    let _geoip_updater = state.geo.db().clone().spawn_updater();
    let app = build_router(state);

    let listener = TcpListener::bind(&listen_addr)
        .await
        .expect("failed to bind FALCON_REACH_LISTEN_ADDR");

    tracing::info!(%listen_addr, %db_path, "falcon-reach Rust server listening");

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    .expect("server error");
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        let mut sig = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler");
        sig.recv().await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("falcon-reach shutting down");
}
