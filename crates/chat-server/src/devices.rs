//! Linked devices (ADR-0019): one-time link codes, and listing and removing
//! an account's devices.

use std::collections::HashMap;

use axum::{Json, extract::State, http::StatusCode};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    AppState,
    auth::{AuthDevice, Registered, create_device, db, parse_identity_key},
    error::{ApiError, ApiJson},
    limits::{self, ClientIp},
};

const LINK_TTL_MINUTES: i32 = 10;

fn link_hash(code: &str) -> Result<Vec<u8>, ApiError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(code)
        .ok()
        .filter(|b| b.len() == 16)
        .ok_or(ApiError::BadRequest("malformed link code"))?;
    Ok(Sha256::digest(bytes).to_vec())
}

/// Old relays match only the original 32-byte hash. Moving the locked row
/// outside that namespace fences even old completions already waiting on it.
fn cancelled_hash(hash: &[u8]) -> Vec<u8> {
    [&[0][..], hash].concat()
}

async fn was_cancelled(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    hash: &[u8],
) -> Result<bool, ApiError> {
    // A fresh statement sees the marker if the live row moved while we waited.
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM link_requests WHERE code_hash = $1)")
            .bind(cancelled_hash(hash))
            .fetch_one(&mut **tx)
            .await?,
    )
}

#[derive(Serialize)]
pub struct LinkCode {
    /// 16 random bytes, base64url: shown by the new device as a QR code.
    code: String,
}

/// A new device asks for a link code to show.
pub async fn start(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
) -> Result<Json<LinkCode>, ApiError> {
    let db = db(&state)?;
    if let Some(ip) = ip {
        let limit = state.limits.links_per_ip_per_hour;
        limits::take(db, &format!("link-ip:{ip}"), 1, limit, limits::HOUR).await?;
    }
    let code = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>());
    sqlx::query(
        "INSERT INTO link_requests (code_hash, expires_at)
         VALUES ($1, now() + make_interval(mins => $2))",
    )
    .bind(link_hash(&code)?)
    .bind(LINK_TTL_MINUTES)
    .execute(db)
    .await?;
    Ok(Json(LinkCode { code }))
}

#[derive(Deserialize)]
pub struct Code {
    code: String,
}

/// A signed-in device approves a code: the new device joins its account.
pub async fn approve(
    State(state): State<AppState>,
    AuthDevice(device): AuthDevice,
    ApiJson(req): ApiJson<Code>,
) -> Result<StatusCode, ApiError> {
    let hash = link_hash(&req.code)?;
    let mut tx = db(&state)?.begin().await?;
    let row: Option<(Option<Uuid>,)> =
        sqlx::query_as("SELECT account_id FROM link_requests WHERE code_hash = $1 FOR UPDATE")
            .bind(&hash)
            .fetch_optional(&mut *tx)
            .await?;
    let Some((account_id,)) = row else {
        return Err(if was_cancelled(&mut tx, &hash).await? {
            ApiError::Conflict("this code was cancelled")
        } else {
            ApiError::NotFound("unknown or expired link code")
        });
    };
    // Check wall time after acquiring the lock, not at transaction start.
    let active: bool = sqlx::query_scalar(
        "SELECT expires_at > clock_timestamp() FROM link_requests WHERE code_hash = $1",
    )
    .bind(&hash)
    .fetch_one(&mut *tx)
    .await?;
    if !active {
        return Err(ApiError::NotFound("unknown or expired link code"));
    }
    if account_id.is_some() {
        return Err(ApiError::Conflict("this code was already used"));
    }
    let updated = sqlx::query(
        "UPDATE link_requests l SET account_id = d.account_id FROM devices d
         WHERE l.code_hash = $1 AND d.device_id = $2 AND l.expires_at > clock_timestamp()",
    )
    .bind(&hash)
    .bind(device)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(ApiError::NotFound(
            "link code expired or approving device was removed",
        ));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
pub struct LinkStatus {
    /// The new device, once it has completed the link.
    device_id: Option<Uuid>,
}

/// The approving account polls until the new device has registered.
pub async fn status(
    State(state): State<AppState>,
    AuthDevice(device): AuthDevice,
    ApiJson(req): ApiJson<Code>,
) -> Result<Json<LinkStatus>, ApiError> {
    let hash = link_hash(&req.code)?;
    let row: Option<(Option<Uuid>, bool)> = sqlx::query_as(
        "SELECT l.device_id, l.code_hash = $2 FROM link_requests l
         JOIN devices d ON d.account_id = l.account_id
         WHERE l.code_hash IN ($1, $2) AND d.device_id = $3",
    )
    .bind(&hash)
    .bind(cancelled_hash(&hash))
    .bind(device)
    .fetch_optional(db(&state)?)
    .await?;
    let (device_id, cancelled) = row.ok_or(ApiError::NotFound("unknown link code"))?;
    if cancelled {
        return Err(ApiError::Conflict("the new device cancelled linking"));
    }
    Ok(Json(LinkStatus { device_id }))
}

#[derive(Deserialize)]
pub struct Complete {
    code: String,
    /// Base64 identity public key of the new device.
    identity_key: String,
}

/// The new device polls with its code; once approved it is registered like
/// a phone verification (`409` until then).
pub async fn complete(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<Complete>,
) -> Result<Json<Registered>, ApiError> {
    let identity_key = parse_identity_key(&req.identity_key)?;
    let hash = link_hash(&req.code)?;
    let mut tx = db(&state)?.begin().await?;
    let row: Option<(Option<Uuid>, Option<Uuid>, Option<String>)> = sqlx::query_as(
        "SELECT l.account_id, l.device_id, a.username FROM link_requests l
         LEFT JOIN accounts a USING (account_id)
         WHERE l.code_hash = $1 AND l.expires_at > now() FOR UPDATE OF l",
    )
    .bind(&hash)
    .fetch_optional(&mut *tx)
    .await?;
    let (account_id, username) = match row {
        None | Some((_, Some(_), _)) => {
            return Err(ApiError::NotFound("unknown, expired or used link code"));
        }
        Some((None, _, _)) => return Err(ApiError::Conflict("waiting for approval")),
        Some((Some(account), None, username)) => (account, username.unwrap_or_default()),
    };
    let registered = create_device(&mut tx, account_id, username, identity_key).await?;
    sqlx::query("UPDATE link_requests SET device_id = $2 WHERE code_hash = $1")
        .bind(&hash)
        .bind(registered.device_id)
        .execute(&mut *tx)
        .await?;
    let watchers = watchers(&mut tx, account_id).await?;
    tx.commit().await?;
    state.hub.devices_changed(&watchers);
    Ok(Json(registered))
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CancelOutcome {
    Cancelled,
    Completed,
    Unknown,
}

/// Cancel an unused code or report that completion already committed. The
/// code is a bearer secret; this endpoint returns no device details or token.
pub async fn cancel(
    State(state): State<AppState>,
    ApiJson(req): ApiJson<Code>,
) -> Result<Json<CancelOutcome>, ApiError> {
    let hash = link_hash(&req.code)?;
    let mut tx = db(&state)?.begin().await?;
    // Serialize on the same row as complete(). Do not filter out expired
    // rows: they can still tell us the outcome until cleanup removes them.
    let row: Option<(Option<Uuid>,)> =
        sqlx::query_as("SELECT device_id FROM link_requests WHERE code_hash = $1 FOR UPDATE")
            .bind(&hash)
            .fetch_optional(&mut *tx)
            .await?;
    let outcome = match row {
        None if was_cancelled(&mut tx, &hash).await? => CancelOutcome::Cancelled,
        None => CancelOutcome::Unknown,
        Some((Some(_),)) => CancelOutcome::Completed,
        Some((None,)) => {
            sqlx::query("UPDATE link_requests SET code_hash = $2 WHERE code_hash = $1")
                .bind(&hash)
                .bind(cancelled_hash(&hash))
                .execute(&mut *tx)
                .await?;
            CancelOutcome::Cancelled
        }
    };
    tx.commit().await?;
    Ok(Json(outcome))
}

#[derive(Serialize)]
pub struct DeviceInfo {
    device_id: Uuid,
    /// Day granularity, like `last_seen_day`.
    added_on: String,
    last_seen_on: Option<String>,
    current: bool,
}

#[derive(Serialize)]
pub struct DeviceList {
    devices: Vec<DeviceInfo>,
}

/// This account's devices, oldest first.
pub async fn list(
    State(state): State<AppState>,
    AuthDevice(device): AuthDevice,
) -> Result<Json<DeviceList>, ApiError> {
    let rows: Vec<(Uuid, String, Option<String>)> = sqlx::query_as(
        "SELECT d.device_id, d.created_at::date::text, d.last_seen_day::text
         FROM devices d JOIN devices me ON me.account_id = d.account_id
         WHERE me.device_id = $1 ORDER BY d.created_at, d.device_id",
    )
    .bind(device)
    .fetch_all(db(&state)?)
    .await?;
    let devices = rows
        .into_iter()
        .map(|(device_id, added_on, last_seen_on)| DeviceInfo {
            device_id,
            added_on,
            last_seen_on,
            current: device_id == device,
        })
        .collect();
    Ok(Json(DeviceList { devices }))
}

#[derive(Deserialize)]
pub struct Remove {
    device_id: Uuid,
}

/// Removes another device of this account: its token, queue, key packages
/// and memberships go with it. The remaining devices then commit its
/// removal from each group (ADR-0019).
pub async fn remove(
    State(state): State<AppState>,
    AuthDevice(device): AuthDevice,
    ApiJson(req): ApiJson<Remove>,
) -> Result<StatusCode, ApiError> {
    if req.device_id == device {
        return Err(ApiError::BadRequest(
            "use another device to remove this one",
        ));
    }
    let mut tx = db(&state)?.begin().await?;
    let (account,): (Uuid,) = sqlx::query_as("SELECT account_id FROM devices WHERE device_id = $1")
        .bind(device)
        .fetch_one(&mut *tx)
        .await?;
    let watchers = watchers(&mut tx, account).await?;
    let deleted = sqlx::query("DELETE FROM devices WHERE device_id = $1 AND account_id = $2")
        .bind(req.device_id)
        .bind(account)
        .execute(&mut *tx)
        .await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::NotFound("no such device on this account"));
    }
    tx.commit().await?;
    state.hub.disconnect(&req.device_id);
    state.hub.devices_changed(&watchers);
    Ok(StatusCode::NO_CONTENT)
}

const MAX_ACCOUNTS: usize = 200;

#[derive(Deserialize)]
pub struct DevicesOf {
    account_ids: Vec<Uuid>,
}

#[derive(Serialize)]
pub struct AccountDevices {
    /// Account id → its devices, oldest first. Deleted accounts are absent.
    devices: HashMap<Uuid, Vec<Uuid>>,
}

/// `POST /v1/devices/of`: other members' current devices, so clients can
/// keep every member's devices in their groups (ADR-0022).
pub async fn of(
    State(state): State<AppState>,
    AuthDevice(device): AuthDevice,
    ApiJson(req): ApiJson<DevicesOf>,
) -> Result<Json<AccountDevices>, ApiError> {
    if req.account_ids.is_empty() || req.account_ids.len() > MAX_ACCOUNTS {
        return Err(ApiError::BadRequest("ask for 1 to 200 accounts"));
    }
    let db = db(&state)?;
    let key = format!("devices-of:{device}");
    limits::take(
        db,
        &key,
        1,
        state.limits.device_lists_per_hour,
        limits::HOUR,
    )
    .await?;
    // Account ids are random and learned only from groups or a username
    // lookup (which returns devices too), so this reveals nothing more.
    let rows: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT account_id, device_id FROM devices WHERE account_id = ANY($1)
         ORDER BY created_at, device_id",
    )
    .bind(&req.account_ids)
    .fetch_all(db)
    .await?;
    let mut devices: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for (account, device) in rows {
        devices.entry(account).or_default().push(device);
    }
    Ok(Json(AccountDevices { devices }))
}

/// Lock all devices of an already locked account before deleting or replacing
/// them. Delivery may lock more than one of these devices in UUID order.
/// Acquire the same order before any cascade, including the request device.
pub(crate) async fn lock_account_devices(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    account: Uuid,
) -> Result<Vec<Uuid>, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT device_id FROM devices WHERE account_id = $1 ORDER BY device_id FOR UPDATE",
    )
    .bind(account)
    .fetch_all(&mut **tx)
    .await?)
}

/// Devices to tell when `account`'s devices change: its own and those of
/// everyone sharing a conversation with it (ADR-0022). Call before
/// deleting devices, whose memberships go with them.
pub async fn watchers(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    account: Uuid,
) -> Result<Vec<Uuid>, ApiError> {
    let rows: Vec<(Uuid,)> = sqlx::query_as(
        "SELECT device_id FROM devices WHERE account_id = $1
         UNION
         SELECT theirs.device_id FROM conversation_members mine
         JOIN devices d ON d.device_id = mine.device_id
         JOIN conversation_members theirs USING (conversation_id)
         WHERE d.account_id = $1",
    )
    .bind(account)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows.into_iter().map(|(d,)| d).collect())
}
