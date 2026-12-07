//! Chat server: a modular monolith (ADR-0005). Modules for blobs, push and
//! call signalling are added here as they land.

// Shared test support also compiles as an integration-test helper.
#[cfg(test)]
extern crate self as chat_server;
#[cfg(test)]
mod account_send_limits_tests;
#[cfg(test)]
mod storage_drain;
#[cfg(test)]
mod storage_multipart_test;
#[cfg(test)]
mod storage_tracked_future;

mod account;
mod auth;
pub mod backup;
pub mod blobs;
pub mod calls;
pub mod config;
mod delivery;
mod devices;
mod error;
mod groups;
mod hub;
pub mod invites;
pub mod keys;
pub mod limits;
pub mod metrics;
/// Experimental presence storage primitives.
pub mod presence;
mod presence_replacement;
mod presence_routes;
pub mod push;
mod reports;
mod stats;
pub mod storage;
pub mod tiles;
pub mod turn;
mod ws;

use std::{sync::Arc, time::Duration};

use axum::{
    Router,
    extract::State,
    http::StatusCode,
    routing::{get, post, put},
};
use sqlx::PgPool;

pub use config::Config;

#[derive(Clone)]
pub struct AppState {
    pub db: Option<PgPool>,
    pub hub: hub::Hub,
    pub push: Option<Arc<push::PushSender>>,
    pub limits: limits::Limits,
    pub send_buckets: Arc<limits::SendBuckets>,
    /// Failed `/v1/ws` sign-ins per client IP (see [`limits::FailureBuckets`]).
    pub ws_auth: Arc<limits::FailureBuckets>,
    pub metrics: Arc<metrics::Metrics>,
    /// Sign-up without an invite (ADR-0021); off in production.
    pub open_registration: bool,
    /// Experimental presence transport; disabled by default.
    pub experimental_presence: bool,
    /// Encrypted attachments (ADR-0023); `None` turns them off.
    pub blobs: Option<Arc<dyn object_store::ObjectStore>>,
    /// STUN/TURN servers handed to calling clients (ADR-0028).
    pub turn: Arc<turn::TurnConfig>,
    /// The SFU for group calls (ADR-0031); unset turns group calls off.
    pub livekit: Arc<calls::LiveKitConfig>,
    /// Outgoing requests (LiveKit's API, map downloads).
    pub http: reqwest::Client,
    /// Map areas downloaded on demand (ADR-0033); off unless configured.
    pub tiles: Arc<tiles::Tiles>,
}

impl AppState {
    pub fn new(db: Option<PgPool>) -> Self {
        Self {
            db,
            open_registration: false,
            experimental_presence: false,
            blobs: None,
            turn: Arc::default(),
            livekit: Arc::default(),
            tiles: Arc::default(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .build()
                .expect("HTTP client"),
            hub: hub::Hub::default(),
            push: None,
            limits: limits::Limits::default(),
            send_buckets: Arc::default(),
            ws_auth: Arc::new(limits::FailureBuckets::new(Duration::from_secs(60))),
            metrics: Arc::default(),
        }
    }

    pub fn with_blobs(mut self, store: Arc<dyn object_store::ObjectStore>) -> Self {
        self.blobs = Some(store);
        self
    }

    pub fn with_turn(mut self, turn: turn::TurnConfig) -> Self {
        self.turn = Arc::new(turn);
        self
    }

    pub fn with_livekit(mut self, livekit: calls::LiveKitConfig) -> Self {
        self.livekit = Arc::new(livekit);
        self
    }

    pub fn with_tiles(mut self, tiles: tiles::TilesConfig) -> Self {
        self.tiles = Arc::new(tiles::Tiles::new(tiles));
        self
    }

    pub fn with_open_registration(mut self, open: bool) -> Self {
        self.open_registration = open;
        self
    }

    pub fn with_experimental_presence(mut self, enabled: bool) -> Self {
        self.experimental_presence = enabled;
        self
    }

    pub fn with_limits(mut self, limits: limits::Limits) -> Self {
        self.limits = limits;
        self
    }

    pub fn with_push(mut self, push: push::PushSender) -> Self {
        self.push = Some(Arc::new(push));
        self
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new(None)
    }
}

pub fn router(state: AppState) -> Router {
    let mut app = Router::new();
    if state.experimental_presence {
        let presence = Router::new()
            .route(
                "/v1/experimental/presence/consent",
                post(presence_routes::consent),
            )
            .route(
                "/v1/experimental/presence/generation",
                post(presence_routes::generation),
            )
            .route(
                "/v1/experimental/presence/grant",
                post(presence_routes::grant),
            )
            .route(
                "/v1/experimental/presence/lease",
                post(presence_routes::lease),
            )
            .route(
                "/v1/experimental/presence/poll",
                post(presence_routes::poll),
            )
            .layer(axum::middleware::map_response(presence_routes::no_store));
        app = app.merge(presence);
    }
    app.route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(readyz))
        .route("/v1/register", post(auth::register))
        .route("/v1/invites", post(invites::create))
        .route("/v1/keys", post(keys::upload))
        .route("/v1/keys/claim", post(keys::claim))
        .route("/v1/keys/count", get(keys::count))
        .route("/v1/lookup", post(keys::lookup))
        .route("/v1/groups/epoch", post(groups::epoch))
        .route("/v1/link/start", post(devices::start))
        .route("/v1/link/approve", post(devices::approve))
        .route("/v1/link/status", post(devices::status))
        .route("/v1/link/complete", post(devices::complete))
        .route("/v1/link/cancel", post(devices::cancel))
        .route("/v1/devices", get(devices::list))
        .route("/v1/storage", get(storage::usage))
        .route("/v1/devices/remove", post(devices::remove))
        .route("/v1/devices/of", post(devices::of))
        .route(
            "/v1/backup",
            put(backup::upload)
                .get(backup::download)
                .layer(axum::extract::DefaultBodyLimit::max(
                    backup::MAX_BACKUP_BYTES as usize,
                )),
        )
        .route(
            "/v1/blobs",
            put(blobs::upload).layer(axum::extract::DefaultBodyLimit::max(
                blobs::MAX_BLOB_BYTES as usize,
            )),
        )
        .route("/v1/blobs/capabilities", get(blobs::capabilities))
        .route(
            "/v1/blobs/transfers/{transfer_id}",
            get(blobs::transfer_status),
        )
        .route("/v1/blobs/{id}", get(blobs::download))
        .route("/v1/blobs/uploads", post(blobs::create_upload))
        .route("/v1/blobs/uploads/{id}", get(blobs::upload_status))
        .route(
            "/v1/blobs/uploads/{id}/{part}",
            put(blobs::put_part).layer(axum::extract::DefaultBodyLimit::max(
                blobs::UPLOAD_PART_BYTES as usize,
            )),
        )
        .route(
            "/v1/blobs/uploads/{id}/complete",
            post(blobs::complete_upload),
        )
        .route("/v1/backup/key", put(backup::set_key).get(backup::status))
        .route("/v1/backup/setup", post(backup::create_key))
        .route(
            "/v1/backup/first",
            put(backup::upload_first).layer(axum::extract::DefaultBodyLimit::max(
                backup::MAX_BACKUP_BYTES as usize,
            )),
        )
        .route("/v1/backup/delete", post(backup::delete))
        .route("/v1/backup/restore", post(backup::restore))
        .route("/v1/reports", post(reports::create))
        .route("/v1/account", get(account::current))
        .route("/v1/account/username", post(account::rename))
        .route(
            "/v1/account/delete/prepare",
            post(account::prepare_deletion),
        )
        .route("/v1/account/delete", post(account::delete))
        .route("/v1/push/key", get(push::public_key))
        .route("/v1/push/subscription", post(push::subscribe))
        .route("/v1/push/unsubscribe", post(push::unsubscribe))
        .route("/v1/turn", get(turn::credentials))
        .route("/v1/stats/calls", post(stats::calls))
        .route("/v1/tiles/info", get(tiles::info))
        .route("/v1/tiles/{z}/{x}/{y}", get(tiles::tile))
        .route("/v1/calls/join", post(calls::join))
        .route("/v1/calls/status", post(calls::status))
        .route("/v1/ws", get(ws::upgrade))
        .with_state(state)
}

/// Kubernetes readiness: ready once the database (if configured) answers.
async fn readyz(State(state): State<AppState>) -> (StatusCode, &'static str) {
    match &state.db {
        Some(db) => match sqlx::query("SELECT 1").execute(db).await {
            Ok(_) => (StatusCode::OK, "ready"),
            Err(e) => {
                tracing::warn!(error = %e, "readiness check failed");
                (StatusCode::SERVICE_UNAVAILABLE, "database unavailable")
            }
        },
        None => (StatusCode::OK, "ready (no database configured)"),
    }
}

pub async fn connect_db(url: &str) -> anyhow::Result<PgPool> {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(10)
        .connect(url)
        .await?;
    migrate(&pool).await?;
    Ok(pool)
}

pub async fn migrate(pool: &PgPool) -> anyhow::Result<()> {
    sqlx::migrate!("./migrations").run(pool).await?;
    Ok(())
}

/// Hourly retention cleanup (30-day queue, expired keys and codes).
pub async fn run_maintenance(db: PgPool) {
    let mut interval = tokio::time::interval(Duration::from_secs(3600));
    loop {
        interval.tick().await;
        if let Err(e) = delivery::expire(&db).await {
            tracing::error!(error = %e, "retention cleanup failed");
        }
    }
}
