//! Client WebSocket: binary Protobuf `ClientFrame`s in, `ServerFrame`s out.
//!
//! Flow: the client authenticates with its device token, the server
//! flushes the device's queue, then pushes new envelopes as they arrive.
//! Envelopes stay queued until the client acks them, so anything unacked
//! is redelivered on the next connection.

use std::time::{Duration, Instant};

use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    response::{IntoResponse, Response},
};
use chat_proto::v1::{
    AuthResult, ClientFrame, ContentType, DevicesChanged, Error, Pong, SendEnvelope, SendResult,
    ServerFrame, client_frame, server_frame,
};
use prost::Message as _;
use sqlx::PgPool;
use std::net::IpAddr;
use tokio::{sync::mpsc, time};
use uuid::Uuid;

use crate::{
    AppState,
    auth::device_for_token,
    delivery::{self, SendOutcome},
    error::ApiError,
    hub::{Registration, Wake},
    keys, limits,
    metrics::ConnectionGuard,
};

/// Upper bound on one frame; attachments go to blob storage, not the socket.
const MAX_FRAME_BYTES: usize = 256 * 1024;
const AUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// Keeps proxies (Traefik idle timeout) from closing quiet connections.
const PING_INTERVAL: Duration = Duration::from_secs(30);

pub async fn upgrade(
    limits::ClientIp(ip): limits::ClientIp,
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> Response {
    // A failed `Authenticate` frame means a token lookup in the database;
    // per client IP below `ws_auth_failures_per_minute`, refused at the
    // upgrade itself (memory: per-replica is enough, as for sends).
    if !state
        .ws_auth
        .allow(&ip, state.limits.ws_auth_failures_per_minute)
    {
        return ApiError::TooManyRequests(
            "too many failed sign-ins from your address; try again later",
        )
        .into_response();
    }
    ws.max_message_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            if let Err(e) = Session::new(socket, state, ip).run().await {
                tracing::debug!(error = %e, "websocket session ended");
            }
        })
}

struct Authed {
    device: Uuid,
    _registration: Registration,
    _counted: ConnectionGuard,
    wake: mpsc::Receiver<Wake>,
    /// Highest queue_id sent on this connection.
    cursor: i64,
}

struct Session {
    socket: WebSocket,
    state: AppState,
    /// The client address, for the failed sign-in limit.
    peer: Option<IpAddr>,
    authed: Option<Authed>,
}

type SessionResult = Result<(), axum::Error>;

impl Session {
    fn new(socket: WebSocket, state: AppState, peer: Option<IpAddr>) -> Self {
        Self {
            socket,
            state,
            peer,
            authed: None,
        }
    }

    async fn run(mut self) -> SessionResult {
        let auth_deadline = time::sleep(AUTH_TIMEOUT);
        tokio::pin!(auth_deadline);
        let mut ping = time::interval(PING_INTERVAL);
        ping.tick().await;

        loop {
            tokio::select! {
                msg = self.socket.recv() => match msg {
                    Some(Ok(Message::Binary(bytes))) => {
                        let was_authed = self.authed.is_some();
                        if let Some(reply) = self.handle_frame(&bytes).await {
                            self.send(reply).await?;
                        }
                        // Just authenticated: deliver the backlog. Later
                        // envelopes arrive through hub wake-ups.
                        if !was_authed && self.authed.is_some() {
                            self.flush(false).await?;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return Ok(()),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(e),
                },
                wake = recv_wake(&mut self.authed) => match wake {
                    Some(Wake::Deliveries) => self.flush(true).await?,
                    Some(Wake::DevicesChanged) => {
                        self.send(reply(0, server_frame::Body::DevicesChanged(DevicesChanged {}))).await?
                    }
                    // The device was removed (ADR-0019).
                    None => {
                        let _ = self.socket.send(Message::Close(None)).await;
                        return Ok(());
                    }
                },
                () = &mut auth_deadline, if self.authed.is_none() => {
                    self.send(error(0, 401, "authentication timeout")).await?;
                    return Ok(());
                }
                _ = ping.tick() => self.socket.send(Message::Ping(Default::default())).await?,
            }
        }
    }

    /// Returns the reply frame, if the request has one.
    async fn handle_frame(&mut self, bytes: &[u8]) -> Option<ServerFrame> {
        let Ok(frame) = ClientFrame::decode(bytes) else {
            return Some(error(0, 400, "malformed frame"));
        };
        let id = frame.request_id;
        let Some(body) = frame.body else {
            return Some(error(id, 400, "empty frame"));
        };
        if let client_frame::Body::Ping(_) = body {
            return Some(reply(id, server_frame::Body::Pong(Pong {})));
        }
        let Some(db) = self.state.db.clone() else {
            return Some(api_error(id, &ApiError::Unavailable));
        };
        let result = match (body, &self.authed) {
            (client_frame::Body::Authenticate(auth), None) => {
                self.authenticate(&db, &auth.token).await
            }
            (client_frame::Body::Authenticate(_), Some(_)) => {
                Err(ApiError::BadRequest("already authenticated"))
            }
            (_, None) => Err(ApiError::Unauthorized("authenticate first")),
            (client_frame::Body::Send(send), Some(a)) => {
                let start = Instant::now();
                let result = send_envelope(&self.state, &db, a.device, send).await;
                let status = result.as_ref().err().map(|e| e.status().as_u16());
                self.state.metrics.observe_send(start.elapsed(), status);
                result
            }
            (client_frame::Body::Ack(ack), Some(a)) => {
                delivery::ack(&db, a.device, &ack.message_id)
                    .await
                    .map(|()| None)
            }
            (client_frame::Body::Ping(_), _) => unreachable!("handled above"),
        };
        match result {
            Ok(Some(body)) => Some(reply(id, body)),
            // Acks are fire-and-forget.
            Ok(None) => None,
            Err(e) => Some(api_error(id, &e)),
        }
    }

    async fn authenticate(
        &mut self,
        db: &PgPool,
        token: &str,
    ) -> Result<Option<server_frame::Body>, ApiError> {
        if !self
            .state
            .ws_auth
            .allow(&self.peer, self.state.limits.ws_auth_failures_per_minute)
        {
            return Err(ApiError::TooManyRequests(
                "too many failed sign-ins from your address; try again later",
            ));
        }
        let device = match device_for_token(db, token).await {
            Ok(Some(device)) => device,
            Ok(None) => {
                self.state.ws_auth.record(self.peer);
                return Err(ApiError::Unauthorized("invalid token"));
            }
            Err(e) => return Err(e),
        };
        let key_packages = keys::available(db, device).await?;
        let (registration, wake) = self.state.hub.register(device);
        self.authed = Some(Authed {
            device,
            _registration: registration,
            _counted: ConnectionGuard::new(&self.state.metrics.connections),
            wake,
            cursor: 0,
        });
        Ok(Some(server_frame::Body::AuthResult(AuthResult {
            device_id: device.as_bytes().to_vec(),
            key_packages,
            exact_roster_sends: true,
        })))
    }

    /// Sends every queued envelope this connection hasn't sent yet. `live`:
    /// woken by a new envelope, so its wait counts as delivery latency (a
    /// backlog after connecting does not).
    async fn flush(&mut self, live: bool) -> SessionResult {
        let (Some(db), Some(authed)) = (self.state.db.clone(), self.authed.as_mut()) else {
            return Ok(());
        };
        loop {
            let batch = match delivery::pending(&db, authed.device, authed.cursor).await {
                Ok(batch) => batch,
                Err(e) => {
                    tracing::error!(error = ?e, "reading queue failed");
                    // Initial catch-up must fail closed. A later Pong must not
                    // imply that an unread backlog reached the client.
                    if !live {
                        return Err(axum::Error::new(std::io::Error::other(
                            "initial delivery queue read failed",
                        )));
                    }
                    return Ok(());
                }
            };
            let full = batch.len() as i64 == delivery::BATCH;
            let fetched = Instant::now();
            for item in batch {
                authed.cursor = item.queue_id;
                let frame = reply(0, server_frame::Body::Deliver(item.envelope));
                self.socket
                    .send(Message::Binary(frame.encode_to_vec().into()))
                    .await?;
                if live {
                    let waited = item.waited + fetched.elapsed().as_secs_f64();
                    self.state.metrics.delivery_seconds.observe(waited);
                }
            }
            if !full {
                return Ok(());
            }
        }
    }

    async fn send(&mut self, frame: ServerFrame) -> SessionResult {
        self.socket
            .send(Message::Binary(frame.encode_to_vec().into()))
            .await
    }
}

/// Free function rather than a method: `&Session` isn't `Send` (the socket
/// isn't `Sync`), so it can't be held across awaits.
async fn send_envelope(
    state: &AppState,
    db: &PgPool,
    sender: Uuid,
    send: SendEnvelope,
) -> Result<Option<server_frame::Body>, ApiError> {
    if !state
        .send_buckets
        .allow(sender, state.limits.sends_per_minute)
    {
        return Err(ApiError::TooManyRequests("sending too fast; slow down"));
    }
    let envelope = send
        .envelope
        .ok_or(ApiError::BadRequest("missing envelope"))?;
    // A commit may have only welcome recipients. An exact roster can be
    // empty when the sender is the only current member.
    let recipients = delivery::parse_recipients(
        &send.recipient_devices,
        send.welcome.is_some() || send.require_exact_roster,
    )?;
    if send.require_exact_roster
        && (recipients.len() != send.recipient_devices.len() || !send.welcome_recipients.is_empty())
    {
        return Err(ApiError::BadRequest("invalid exact-roster recipient list"));
    }
    let welcome_recipients = match &send.welcome {
        Some(_) => delivery::parse_recipients(&send.welcome_recipients, false)?,
        None => Vec::new(),
    };
    // First contacts (welcomes) are the spam vector: cap them per day.
    let first_contacts = if envelope.content_type == i32::from(ContentType::Welcome) {
        recipients.len()
    } else {
        welcome_recipients.len()
    };
    if first_contacts > 0 && !send.require_exact_roster {
        let key = format!("welcome:{sender}");
        let limit = state.limits.welcomes_per_day;
        limits::take(db, &key, first_contacts as i32, limit, limits::DAY).await?;
    }
    let outcome = delivery::send(
        db,
        &state.limits,
        delivery::Send {
            sender,
            envelope: &envelope,
            recipients: &recipients,
            welcome: send
                .welcome
                .as_ref()
                .map(|w| (w, welcome_recipients.as_slice())),
            // A commit states the membership it leaves behind (ADR-0035). An
            // empty list leaves the conversation's members unchanged.
            members: &send.members,
            require_exact_roster: send.require_exact_roster,
        },
    )
    .await?;
    if let SendOutcome::Accepted { removed } = &outcome {
        // Devices the commit took out: their sessions re-check and close.
        state.hub.devices_changed(removed);
        let silent = send.silent;
        for device in recipients.iter().chain(&welcome_recipients) {
            state.hub.wake(device);
            if !silent && let Some(push) = state.push.clone() {
                // A backgrounded iOS PWA can keep its WebSocket open while
                // JavaScript is suspended. Push even when a session exists.
                let (db, device) = (db.clone(), *device);
                tokio::spawn(async move { push.notify(&db, device).await });
            }
        }
    }
    Ok(Some(server_frame::Body::SendResult(SendResult {
        accepted: matches!(outcome, SendOutcome::Accepted { .. }),
        epoch_conflict: outcome == SendOutcome::EpochConflict,
        roster_conflict: outcome == SendOutcome::RosterConflict,
    })))
}

async fn recv_wake(authed: &mut Option<Authed>) -> Option<Wake> {
    match authed {
        Some(a) => a.wake.recv().await,
        None => std::future::pending().await,
    }
}

fn reply(request_id: u64, body: server_frame::Body) -> ServerFrame {
    ServerFrame {
        request_id,
        body: Some(body),
    }
}

fn api_error(request_id: u64, e: &ApiError) -> ServerFrame {
    if let ApiError::Internal(err) = e {
        tracing::error!(error = %err, "websocket request failed");
    }
    error(request_id, u32::from(e.status().as_u16()), e.message())
}

fn error(request_id: u64, code: u32, message: &str) -> ServerFrame {
    reply(
        request_id,
        server_frame::Body::Error(Error {
            code,
            message: message.to_owned(),
        }),
    )
}
