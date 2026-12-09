// SPDX-License-Identifier: AGPL-3.0-only

pub mod config;
pub mod geo;
pub mod geoip_db;
pub mod http;
pub mod policy;
pub mod ratelimit;
pub mod store;
pub mod updater;

pub use config::{canonicalize_ip, GeoIpFallback, SaltMode, ServerConfig, TrustedProxies};
pub use geoip_db::{
    GeoDiagnosticsSnapshot, GeoIpDbConfig, GeoIpDbManager, GeoIpDbState, GeoResolutionSource,
};
pub use http::{build_router, AppState};
pub use policy::{
    evaluate_decision, is_within_maintenance_window, Decision, MaintenanceWindow, Manifest, Policy,
};
pub use store::{BackfillReport, VisitRecord, VisitStore, VisitorLedgerResponse};
pub use updater::{sha256_hex, verify_webhook_signature, RuntimeUpdater, UpdaterConfig, UpdaterState};
