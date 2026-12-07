# 11 — Server API (v1)

**Status:** Implemented in `crates/chat-server` (Phase 1, in progress).

REST endpoints take and return JSON. Binary values (keys, key packages) are
standard base64. Errors are `{"error": "<message>"}` with an HTTP status.
Authenticated endpoints need `Authorization: Bearer <device token>`.

## Accounts and devices

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `POST /v1/register` | — | `{username, invite?, identity_key}` → `{account_id, device_id, token, username}` (ADR-0021). Creates the account and its first device. `username` is `name.NN` (3–20 letters, digits or `_` starting with a letter, a dot, 2–4 digits), stored lowercase: `400` if malformed, `409` if taken. `invite` is required unless the server runs with `CHAT_REGISTRATION=open`: `403` if missing, used or expired. More devices join by link (below) |
| `POST /v1/invites` | ✓ | → `{code, expires_in_days}`: a single-use invite, valid 7 days, shared as `https://<host>/#invite=<code>`. At most 5 unused per account (`429`) |

The operator creates the first invite on the server:
`chat-server create-invite https://chat.example.com`. Invites are stored
as hashes, and deleted when used, so who invited whom is not kept.

The token is 32 random bytes; the server stores only its SHA-256 hash.
Each device's coarse last-seen *day* is recorded on authentication.

### Deleting an account (FR-ID-9)

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `GET /v1/account` | ✓ | Returns `{account_id, username}` for the authenticated device's account. The response uses `Cache-Control: no-store`; clients must check the account ID and session before applying it. It does not expose another account's profile. |
| `POST /v1/account/username` | ✓ | `{username, request_id}` renames the account. The request ID is a UUID scoped to the account. Retrying it with the same normalized name returns the current account identity; using it with another name returns `409`. New requests are limited to 5 per account per day, including no-ops. Taken and retired names return `409`. |
| `POST /v1/account/delete/prepare` | ✓ | `{username, authorization}` confirms the current username before departures. The client generates 32 random bytes as 64 lowercase hex characters and stores the secret in encrypted device storage before sending. The server stores its SHA-256 digest. An identical retry succeeds after a rename. The authorization is bound to the account and device and expires after 24 hours. An expired authorization returns `409`; confirm the current username again with a new secret. |
| `POST /v1/account/delete` | ✓ | `{authorization}` deletes the account once. The current name is released; retired names remain reserved. The authorization is removed with the account. A lost final response can leave the outcome unknown because the device token is also deleted. Old clients can still send `{username}`, but their departures remain exposed to the rename race. Neither method makes departures, cancellation, or late sends atomic. |

Deletes the account and, by cascade:
- its devices and tokens;
- queued envelopes, key packages and claims;
- conversation memberships and link codes;
- reports *about* it.

It also deletes the number's verification codes and request log, and closes
its devices' WebSockets. Rate-limit windows naming its devices expire
within two days. The number can sign up again as a new account. The web
client first sends a leave proposal in every group, so other members'
groups drop it, then erases local storage.

Deleting the reports about an account favours the deleted user's privacy
over moderation history. Revisit if abusers start deleting accounts to
escape reports.

### Attachments (FR-MED-2/3, ADR-0023)

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `PUT /v1/blobs` | ✓ | raw encrypted bytes, `Content-Length` required (≤ 100 MB + 1 MB overhead) → `{blob_id, expires_in_days: 30}` |
| `GET /v1/blobs/{blob_id}` | ✓ | → the bytes, or `404` once expired. A single `Range: bytes=a-b` gives `206` with `Content-Range` (`416` outside the blob) |
| `GET /v1/blobs/capabilities` | ✓ | → `{transferIdempotency: 1}` when recoverable multipart creation is supported |
| `POST /v1/blobs/uploads` | ✓ | `{size, transfer_id?, ciphertext_sha256?}` → `{upload_id, part_bytes: 8 MiB, parts, expires_in_hours: 24}`. `transfer_id` is a caller-generated UUID and `ciphertext_sha256` is its lowercase 64-hex ciphertext SHA-256. They are optional as a pair for legacy clients. The idempotency key is `(device_id, transfer_id)`: an exact same-device retry returns the original upload without another quota debit; changed values give `409`. Another device may independently use the same UUID |
| `GET /v1/blobs/transfers/{transfer_id}` | ✓ | → `{state: "uploading", upload_id}` or `{state: "complete", blob_id}`. Only the creating device can inspect its transfer; another device gets `404`. Expired keys return `409` and cannot create another upload for that device |
| `PUT /v1/blobs/uploads/{id}/{n}` | ✓ | part `n` (exactly `part_bytes`, the last may be shorter; may be sent again) → `204`. Only the device that started the upload |
| `GET /v1/blobs/uploads/{id}` | ✓ | → `{parts, received: [n, …]}`, to resume |
| `POST /v1/blobs/uploads/{id}/complete` | ✓ | → `{blob_id, expires_in_days: 30}` (same id); `409` while parts are missing or the stored full ciphertext SHA-256 differs from the declared transfer digest. A recoverable completion retry returns the original blob after session cleanup |

The server only ever sees ciphertext. The key and hash travel inside the
E2EE message that references the blob (an `Attachment` content body;
format in ADR-0024). Blobs are deleted 30 days after
upload, whether or not they were fetched. One account keeps at most
2048 MiB of attachments at once, and one device uploads at most 2048 MiB a
day (see *Abuse limits*).

### Backup and restore (ADR-0022)

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `GET /v1/backup/key` | ✓ | → `{configured, snapshot_recorded}`. The status describes the account, not this device. A recorded snapshot is not proof that it can be restored. Responses must not be cached. |
| `PUT /v1/backup/key` | ✓ | Legacy registration. `{auth_hash}` (base64 SHA-256 of the auth secret derived from the recovery key) → `204` for a new key or an identical retry; `409` for a different existing key or a concurrent status change. It never replaces an existing key or backup. |
| `POST /v1/backup/setup` | ✓ | Fresh registration after save confirmation. `{auth_hash}` as above → `204` only for a new key; `409` if any key exists. Never use this request to resume interrupted setup. |
| `PUT /v1/backup/first` | ✓ | First upload only. Raw encrypted bytes, `Content-Length` required (≤ 100 MB), `X-Backup-Verifier` is the same base64 `auth_hash`. → `204` if the current registration matches and has neither a legacy blob nor a current object; `409` otherwise. The server rechecks the verifier, both snapshot fields, and device authorization before publication. The request never registers a key or replaces a snapshot. |
| `PUT /v1/backup` | ✓ | Established-device upload: raw encrypted bytes, `Content-Length` required (≤ 100 MB), kept in the blob store → `204`; `409` without a key |
| `GET /v1/backup` | ✓ | → the account's backup (raw bytes) or `404` |
| `POST /v1/backup/delete` | ✓ | → `204`: backups off |
| `POST /v1/backup/restore` | — | `{username, auth, identity_key}` → `{account_id, device_id, token, username}`. With the right auth secret and a recorded downloadable object: deletes the account's devices, registers this one and tells members' open sessions (`DevicesChanged`). `401` for a wrong username or key alike. `409` when the key is correct but no downloadable object is recorded; existing devices stay signed in. |

The server never sees the recovery key, the encryption key or anything
readable in a backup. The web client derives keys with HKDF-SHA256 and seals
the backup (gzip, AES-256-GCM). It uploads at most every 10 minutes when
something changed, or on demand.

A restore is limited to 10 attempts an hour from one address and 10 a day
for an account. After 100 wrong recovery secrets in a day, further attempts
for that account get `429` until the next day, so a guessed secret cannot be
reeled off quickly.

### Linked devices (ADR-0019)

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `POST /v1/link/start` | — | → `{code}`: 16 random bytes, base64url, valid 10 minutes. The new device shows it as a QR code |
| `POST /v1/link/approve` | ✓ | `{code}` → `204`; the new device will join this account. `404` unknown or expired, `409` already used or cancelled |
| `POST /v1/link/status` | ✓ | `{code}` → `{device_id}`, `null` until the new device has completed the link. Only the approving account sees it. `409` if the new device cancelled |
| `POST /v1/link/complete` | — | `{code, identity_key}` → `{account_id, device_id, token, username}`, like `register`. `409` until approved; `404` unknown, expired or used. The new device polls this |
| `POST /v1/link/cancel` | — | `{code}` → JSON string: `"cancelled"` (no device was created and the code cannot complete), `"completed"` (the device was already created), or `"unknown"` (no record, e.g. after expiry cleanup). This endpoint does not remove devices or return credentials. |
| `GET /v1/devices` | ✓ | → `{devices: [{device_id, added_on, last_seen_on, current}]}`: this account's devices (days only), oldest first |
| `POST /v1/devices/remove` | ✓ | `{device_id}` → `204`. Another device of this account: deletes it with its token, queue, key packages and memberships, and closes its WebSocket. `400` for the calling device itself |
| `POST /v1/devices/of` | ✓ | `{account_ids}` (1–200) → `{devices: {account_id: [device_id]}}`: current devices of the given accounts; absent accounts were deleted. Account ids are learned only from groups or a username lookup, which returns devices too. Clients use it to keep every member's devices in their groups (ADR-0022) |

Sends to a removed device are not refused: the server drops it from the
recipients until the account's remaining devices commit its removal from
each group. Welcomes must still go to existing devices.

## Key directory

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `POST /v1/keys` | ✓ | `{key_packages: [b64]}` (1–100, ≤ 4 KiB each, ≤ 200 stored per device, 30-day expiry) → `204` |
| `POST /v1/lookup` | ✓ | `{username}` → `{account_id, device_ids}` or `404`. Exact username only; no search or bulk lookup |
| `POST /v1/groups/epoch` | ✓ | `{group_id}` (b64) → `{epoch, last_commit_hash}` (b64 SHA-256 of the accepted commit's ciphertext) or `404` if no commit was recorded. Lets a client that lost the answer to its commit learn whether it was accepted |
| `POST /v1/keys/claim` | ✓ | `{device_ids}` (1–200) → `{key_packages: {device_id: b64}}`. Each package is handed out once; devices with none left are omitted |
| `GET /v1/keys/count` | ✓ | → `{available}`: this device's unused key packages with more than 3 days left before they expire |

## WebSocket `GET /v1/ws`

Binary Protobuf frames (`proto/chat/v1/envelope.proto`): `ClientFrame` in,
`ServerFrame` out. Replies echo the request's `request_id`; pushed
deliveries have `request_id = 0`.

1. **Authenticate** within 10 s: `Authenticate{token}` → `AuthResult{device_id, key_packages}`.
   `key_packages` is the same count as `GET /v1/keys/count`. The web client
   tops up to 20 whenever fewer than 10 are left: on connect, after joining
   a conversation, and every 6 hours while connected.
   Browsers can't set WebSocket headers and URLs end up in logs, so the
   token travels in the first frame.
2. The server then sends every queued `Deliver{Envelope}` for the device,
   oldest first, and pushes new ones as they arrive.
3. **Ack**`{message_id}` deletes an envelope from the device's queue. No
   reply. Anything unacked is redelivered on the next connection, so
   clients must de-duplicate by `message_id`.
4. **Send**`{envelope, recipient_devices}` → `SendResult{accepted, epoch_conflict}`.
   The server stores one queue entry per recipient device before replying.
   - `HANDSHAKE` envelopes (MLS commits) set `epoch` to the epoch the
     commit was built on. The server accepts exactly one commit per epoch
     per conversation; a loser gets `epoch_conflict = true`, processes the
     winning commit, and retries.
   - `PROPOSAL` envelopes (e.g. a member leaving, ADR-0016) are delivered
     without epoch ordering; another member later commits them.
   - **Authorisation (ADR-0017):** non-welcome envelopes must come from a
     member of the conversation and go to members (`403` otherwise). A
     `WELCOME` may start a new conversation or come from a member, and only
     reaches devices whose key packages the sender claimed in the last 7
     days. Its recipients become members.
   - A commit that adds members sets `welcome` and `welcome_recipients`; the
     server accepts commit and welcome in one transaction.
   - `silent: true` sends no Web Push to any recipient. The web client uses
     it for delivery and read receipts, which are ordinary encrypted MLS
     messages to the conversation; the server learns only that the envelope
     is silent.
   - Limits: ciphertext ≤ 128 KiB, ids ≤ 64 bytes, ≤ 500 recipients, frame
     ≤ 256 KiB, and 100 MiB of envelopes per device per day (see *Abuse
     limits*). Attachments go to blob storage (Phase 2), not the socket.
5. **DevicesChanged** (server → client, unsolicited): a member's devices
   changed (restore, link, removal, deletion). The client re-checks its
   groups' devices (ADR-0022).
6. **Ping** → **Pong** at the application level. The server also sends
   WebSocket pings every 30 s to keep proxies from closing idle sockets.

Errors arrive as `Error{code, message}` with HTTP-style codes (400, 401,
429, 500, 503).

The web client re-sends after 429, 500 and 503, backing off from 5 s up to
2 minutes, 8 times. After that the message shows "Not sent: Couldn't reach
the server" with a Retry button. A 400 or 403 fails at once, with the
reason shown under the message. Retry re-encrypts the text for the group as
it is now, under the same message id. A request that gets no answer within
20 s is treated as lost: the client reconnects and re-sends.

## Web Push (FR-NOT-1/2)

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `GET /v1/push/key` | — | → `{public_key}`: VAPID public key (base64url) for `pushManager.subscribe` |
| `POST /v1/push/subscription` | ✓ | `PushSubscription.toJSON()` (`{endpoint, keys: {p256dh, auth}}`, HTTPS endpoint) → `204` |
| `POST /v1/push/unsubscribe` | ✓ | → `204` |

For each non-silent queued envelope, the server wakes every live WebSocket
and also sends an **empty** push (no payload, VAPID-signed, TTL 1 day,
urgency high). It does this even when a socket appears open, because iOS can
suspend a PWA while preserving its socket. Pushes are coalesced to at most 1
per 30 s per device. The service worker displays a generic notification for
every push, as Safari requires. Opening it connects to the app, which fetches
the queue. A `404`/`410` from the push service deletes the subscription.
Configure a stable `CHAT_VAPID_PRIVATE_KEY` (from
`chat-server generate-vapid-key`) and a valid `CHAT_VAPID_SUBJECT` contact.
Apple requires a URL or `mailto:` subject and does not expect a new VAPID JWT
more than once per hour. Keep the key stable: changing it invalidates existing
subscriptions.

The server sends only to a known push service, by default `fcm.googleapis.com`
and the subdomains of `push.services.mozilla.com`, `notify.windows.com` and
`push.apple.com`. `CHAT_PUSH_HOSTS` (comma separated) replaces that list, for
self-hosted relays: an entry with a leading `.` covers subdomains but not the
bare domain. `POST /v1/push/subscription` answers `400` for any other
endpoint, and the server never fetches one.

## Reports (FR-ID-8)

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `POST /v1/reports` | ✓ | `{account_id, reason: "spam" \| "harassment" \| "other", messages: [{text, sent_at_ms}]}` → `204`. Up to 20 messages of 4000 characters, which the reporter chose to disclose; `404` unknown account |

Reports are kept 90 days for moderation and are the only message content
the server ever sees in readable form, because the reporter sent it. Blocking is
client-side: the blocked person's messages are dropped on the blocker's
devices, and the block list syncs between them in `DeviceSync`.
Verifiable message franking (FR-SAF-1) is not implemented yet.

Message requests (FR-SAF-3) are client-side too: a conversation whose
members include nobody this user looked up or already talks to is listed
under *Message requests* and can be read but not answered until accepted.

## Abuse limits (FR-SAF-2)

Counted in PostgreSQL in fixed windows (table `rate_limits`), so they hold
across restarts and replicas. Exceeding one gives `429` (HTTP) or
`Error{429}` (WebSocket). A counter does not grow when its own limit refuses
the charge. Authorized message-send charges roll back if the send fails.
Upload attempt and bandwidth budgets can remain charged when later work fails.

| What | Limit | Key |
|------|-------|-----|
| `POST /v1/lookup` | 30 per hour | device |
| `POST /v1/keys/claim` | 300 devices per hour | device |
| Welcomes (first contacts) | 200 recipient devices per day | device |
| Sends over the WebSocket | 600 per minute (token bucket, in memory) | device |
| Authorized sends over the WebSocket | 600 per minute (persistent fixed window; configurable per account) | account |
| Envelope bytes a device sends | 100 MiB per day | device |
| `POST /v1/register` | 10 per hour | client IP |
| `POST /v1/register` | 1000 per day | whole server |
| `POST /v1/invites` | 10 per day (and 5 unused at once) | account |
| `POST /v1/link/start` | 20 per hour | client IP |
| `POST /v1/reports` | 20 per day | device |
| `POST /v1/devices/of` | 120 per hour | device |
| `POST /v1/backup/restore` | 10 per hour | client IP |
| `POST /v1/backup/restore` | 10 per day | account |
| `POST /v1/backup/restore` | 100 wrong recovery secrets per day | account |
| `PUT /v1/blobs`, blob uploads | 2048 MiB per day | device |
| `PUT /v1/backup` and `PUT /v1/backup/first` attempts (shared) | 288 per day | account |
| Backup upload ciphertext | 2048 MiB per day (`CHAT_LIMIT_BLOB_MB_PER_DAY`) | account |
| Ciphertext object storage, including backups and pending uploads | 2048 MiB default; individual overrides | account |
| Ciphertext object storage across the service | unlimited until the operator sets a cap | server |
| `GET /v1/turn` | 20 per day | device |
| `GET /v1/tiles/{z}/{x}/{y}` | 300 per minute (token bucket, in memory) | device |
| New map areas downloaded | 5 per hour | device |

The envelope allowance counts ciphertext bytes to bound queue flooding by a sender.
The separate queue-row cap bounds retained rows for each recipient device. The wrong-secret counter is charged only after the
server checked the recovery secret, so a stranger cannot lock the owner out
of recovery. Attachment and backup upload budgets are charged when an upload starts, even
if it later fails. Confirmed deletion releases stored-byte charges, not daily
attempt or bandwidth budgets.

The client IP is the socket peer, or the last `X-Forwarded-For` entry when
`CHAT_TRUST_PROXY_HEADERS=true` (Helm `server.trustProxyHeaders`, on by
default behind the ingress). Each limit can be changed with
`CHAT_LIMIT_<NAME>`, e.g. `CHAT_LIMIT_CODES_PER_IP_PER_HOUR` (see
`crates/chat-server/src/config.rs`). Negative numeric values fail startup.
The account send default uses `CHAT_LIMIT_SENDS_PER_ACCOUNT_PER_MINUTE`.
Storage caps and individual send overrides use `chat-admin`; see
[server management](server-management.md). The web client keeps a rate-limited message
queued and re-sends it after 5 s, doubling to 2 minutes.

## Storage usage (ADR-0040)

`GET /v1/storage` requires device authentication. It returns only the caller's
account usage: `{used_bytes, reserved_bytes, limit_bytes, overridden}`.
`used_bytes` counts committed ciphertext; `reserved_bytes` counts pending or
interrupted writes. Their sum is the quota charge. `limit_bytes: null` means
unlimited, and zero blocks new storage. `overridden` identifies an individual
account policy. The response never includes server capacity or another account's usage.

Users can view and refresh this information in account settings. Storage includes
attachments, encrypted backups, and upload reservations, not local device data.
An account above its quota can still download and delete existing data.

## Calls (ADR-0028)

| Method & path | Auth | Body → Response |
|---------------|------|-----------------|
| `GET /v1/turn` | ✓ | → `{ice_servers: [{urls, username?, credential?}], ttl}`: STUN servers (`CHAT_STUN_URLS`), and TURN servers (`CHAT_TURN_URLS`) with coturn REST-API credentials when `CHAT_TURN_SECRET` is set. `ttl` is 3600 seconds, the lifetime of those credentials |

| `POST /v1/calls/join` | ✓ | `{conversation_id, call_id}` (base64; call id 16 bytes) → `{url, token}`: a LiveKit room token for a group call (ADR-0031), members of the conversation only (`403` otherwise, `404` when group calls are off) |
| `GET /v1/tiles/info` | ✓ | → `{on_demand, max_zoom}` (ADR-0033) |
| `GET /v1/tiles/{z}/{x}/{y}` | ✓ | → a decompressed vector tile, `204` where empty, `202` + `Retry-After` while its ~40 km area downloads; `404` when off; `429` after 300 tiles a minute or 5 new areas an hour from one device |
| `POST /v1/stats/calls` | — | `{direct, group}`, each `{connected, failed, setup_seconds: [..]}` → `204`: opt-in daily totals (ADR-0032), unauthenticated, 6 per IP a day |
| `POST /v1/calls/status` | ✓ | same body → `{participants}`: how many are in that call now (`0` once it ended) |

TURN credentials are valid for 3600 seconds and are minted per call: coturn
checks the expiry when a client allocates or refreshes, so a call that lasts
longer keeps its allocation. Each device may ask for new credentials 20 times
a day.

Offers, answers, candidates and hang-ups are end-to-end encrypted messages
(`Call` content); the server only relays them.

## Retention

An hourly job deletes queue entries older than 30 days (FR-MSG-9), expired
key packages and codes, code-request logs older than a day and rate-limit
windows older than two days, and reports older than 90 days.

## Not yet implemented

- Sealed sender: the server stores which devices belong to which
  conversation (ADR-0017).
- Multi-replica fan-out (PostgreSQL LISTEN/NOTIFY or Valkey pub/sub).
