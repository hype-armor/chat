//! Encrypted backups and restore (ADR-0022).
mod support;

use std::time::Duration;

use axum::{body::Body, http::Request};
use base64::{Engine, engine::general_purpose::STANDARD};
use chat_proto::v1::server_frame;
use chat_server::limits::Limits;
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use support::TestServer;
use tower::ServiceExt;

fn auth_secret(seed: u8) -> (String, String) {
    let secret = [seed; 32];
    (
        STANDARD.encode(secret),
        STANDARD.encode(Sha256::digest(secret)),
    )
}

#[sqlx::test]
async fn backing_up_and_restoring_onto_a_new_device(pool: PgPool) {
    let server = TestServer::start_with_limits(
        pool,
        Limits {
            restores_per_account_per_day: 3,
            ..Limits::default()
        },
    )
    .await;
    let (alice, alice_token) = server.register("alice.01").await;
    let (bob, bob_token) = server.register("bob.01").await;
    server.admit(b"c", &[alice, bob]).await;
    let (secret, hash) = auth_secret(7);

    // A recovery key comes first; backups can be larger than JSON bodies.
    let blob = vec![42u8; 3 * 1024 * 1024];
    assert_eq!(
        server
            .raw("PUT", "/v1/backup", &alice_token, blob.clone())
            .await
            .0,
        409
    );
    let (status, _) = server
        .put_json("/v1/backup/key", &alice_token, json!({ "auth_hash": hash }))
        .await;
    assert_eq!(status, 204);
    assert_eq!(
        server
            .raw("PUT", "/v1/backup", &alice_token, blob.clone())
            .await
            .0,
        204
    );
    let (status, fetched) = server.raw("GET", "/v1/backup", &alice_token, vec![]).await;
    assert_eq!((status, fetched.len()), (200, blob.len()));

    // Wrong key or unknown username: the same refusal.
    let restore = |username: &str, auth: &str| json!({ "username": username, "auth": auth, "identity_key": STANDARD.encode(b"new") });
    let (wrong, _) = auth_secret(8);
    assert_eq!(
        server
            .post("/v1/backup/restore", None, restore("alice.01", &wrong))
            .await
            .0,
        401
    );
    assert_eq!(
        server
            .post("/v1/backup/restore", None, restore("nobody.01", &secret))
            .await
            .0,
        401
    );

    // Restoring replaces Alice's devices; Bob's open session hears about it.
    let mut old = server.connect(&alice_token).await;
    let mut bob_ws = server.connect(&bob_token).await;
    let (status, restored) = server
        .post("/v1/backup/restore", None, restore("Alice.01", &secret))
        .await;
    assert_eq!(status, 200, "{restored}");
    assert_eq!(restored["username"], "alice.01");
    let token = restored["token"].as_str().unwrap();
    assert!(old.closed().await, "the old device is signed out");
    assert_eq!(server.get("/v1/devices", Some(&alice_token)).await.0, 401);
    let (_, devices) = server.get("/v1/devices", Some(token)).await;
    assert_eq!(devices["devices"].as_array().unwrap().len(), 1);
    let frame = bob_ws
        .next_frame(Duration::from_secs(5))
        .await
        .expect("notice");
    assert!(
        matches!(frame.body, Some(server_frame::Body::DevicesChanged(_))),
        "{frame:?}"
    );
    let (status, fetched) = server.raw("GET", "/v1/backup", token, vec![]).await;
    assert_eq!((status, fetched), (200, blob));

    // Successful restores per account are limited to three a day. The two
    // wrong secrets below `restore-account` never touched that counter (audit
    // M1): charging it before the check let a stranger lock the owner out.
    for _ in 0..2 {
        assert_eq!(
            server
                .post("/v1/backup/restore", None, restore("alice.01", &secret))
                .await
                .0,
            200
        );
    }
    assert_eq!(
        server
            .post("/v1/backup/restore", None, restore("alice.01", &secret))
            .await
            .0,
        429
    );
}

#[sqlx::test]
async fn new_key_cannot_replace_the_old_backup_and_backups_can_be_deleted(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (_, token) = server.register("ann.01").await;
    let (_, hash) = auth_secret(1);
    server
        .put_json("/v1/backup/key", &token, json!({ "auth_hash": hash }))
        .await;
    assert_eq!(
        server
            .raw("PUT", "/v1/backup", &token, vec![1, 2, 3])
            .await
            .0,
        204
    );
    let (_, other) = auth_secret(2);
    assert_eq!(
        server
            .put_json("/v1/backup/key", &token, json!({ "auth_hash": other }))
            .await
            .0,
        409
    );
    assert_eq!(
        server.raw("GET", "/v1/backup", &token, vec![]).await.1,
        vec![1, 2, 3]
    );
    assert_eq!(
        server.raw("PUT", "/v1/backup", &token, vec![4]).await.0,
        204
    );
    assert_eq!(
        server
            .post("/v1/backup/delete", Some(&token), json!({}))
            .await
            .0,
        204
    );
    assert_eq!(
        server.raw("PUT", "/v1/backup", &token, vec![5]).await.0,
        409
    );
}

#[sqlx::test]
async fn linked_device_cannot_replace_an_existing_backup_key(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (_, original) = server.register("linked.01").await;
    let (secret, hash) = auth_secret(11);
    let (_, replacement) = auth_secret(12);
    assert_eq!(
        server.get("/v1/backup/key", Some(&original)).await.1["configured"],
        false
    );
    assert_eq!(
        server
            .put_json(
                "/v1/backup/key",
                &original,
                json!({ "auth_hash": hash.clone() })
            )
            .await
            .0,
        204
    );
    assert_eq!(
        server.get("/v1/backup/key", Some(&original)).await.1["snapshot_recorded"],
        false
    );
    let snapshot = vec![3, 1, 4, 1, 5];
    assert_eq!(
        server
            .raw("PUT", "/v1/backup", &original, snapshot.clone())
            .await
            .0,
        204
    );
    let (_, started) = server.post("/v1/link/start", None, json!({})).await;
    let code = started["code"].as_str().unwrap();
    assert_eq!(
        server
            .post("/v1/link/approve", Some(&original), json!({ "code": code }))
            .await
            .0,
        204
    );
    let (linked_status, linked) = server
        .post(
            "/v1/link/complete",
            None,
            json!({
                "code": code, "identity_key": STANDARD.encode(b"second-device")
            }),
        )
        .await;
    assert_eq!(linked_status, 200);
    let second = linked["token"].as_str().unwrap();
    let (_, usage_before) = server.get("/v1/storage", Some(&original)).await;
    let (status, state) = server.get("/v1/backup/key", Some(second)).await;
    assert_eq!(status, 200);
    assert_eq!(
        state,
        json!({ "configured": true, "snapshot_recorded": true })
    );
    // Retrying the exact key is idempotent and must retain the snapshot.
    assert_eq!(
        server
            .put_json("/v1/backup/key", &original, json!({ "auth_hash": hash }))
            .await
            .0,
        204
    );
    assert_eq!(
        server.raw("GET", "/v1/backup", &original, vec![]).await.1,
        snapshot
    );
    // A legacy setup request with a different key must not reach the subsequent upload.
    assert_eq!(
        server
            .put_json(
                "/v1/backup/key",
                second,
                json!({ "auth_hash": replacement })
            )
            .await
            .0,
        409
    );
    // A separate nonempty upload also fails after quota reservation is refused.
    sqlx::query("UPDATE storage_policy SET account_bytes = $1 WHERE id = 1")
        .bind(snapshot.len() as i64)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        server.raw("PUT", "/v1/backup", second, vec![9; 3]).await.0,
        429
    );
    assert_eq!(
        server.raw("GET", "/v1/backup", &original, vec![]).await.1,
        snapshot
    );
    let (_, usage_after) = server.get("/v1/storage", Some(&original)).await;
    assert_eq!(usage_after["used_bytes"], usage_before["used_bytes"]);
    assert_eq!(
        usage_after["reserved_bytes"],
        usage_before["reserved_bytes"]
    );
    let (restored_status, restored) = server.post("/v1/backup/restore", None, json!({
        "username": "linked.01", "auth": secret, "identity_key": STANDARD.encode(b"restored-device")
    })).await;
    assert_eq!(restored_status, 200, "{restored}");
    let restored_token = restored["token"].as_str().unwrap();
    assert_eq!(
        server
            .raw("GET", "/v1/backup", restored_token, vec![])
            .await
            .1,
        snapshot
    );
}

async fn first_upload(
    server: &TestServer,
    token: &str,
    verifier: &str,
    size: usize,
    body: Body,
) -> u16 {
    chat_server::router(server.state.clone())
        .oneshot(
            Request::put("/v1/backup/first")
                .header("authorization", format!("Bearer {token}"))
                .header("x-backup-verifier", verifier)
                .header("content-length", size)
                .body(body)
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
        .as_u16()
}

#[sqlx::test]
async fn first_backup_never_creates_a_key_or_replaces_a_snapshot(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (_, token) = server.register("firstcopy.31").await;
    let (_, verifier) = auth_secret(31);
    let (_, other) = auth_secret(32);
    assert_eq!(
        first_upload(&server, &token, &verifier, 1, Body::from(vec![1])).await,
        409
    );
    assert_eq!(
        server.get("/v1/backup/key", Some(&token)).await.1,
        json!({"configured": false, "snapshot_recorded": false})
    );
    let register = || {
        server.post(
            "/v1/backup/setup",
            Some(&token),
            json!({"auth_hash": verifier}),
        )
    };
    assert_eq!(register().await.0, 204);
    assert_eq!(register().await.0, 409);
    assert_eq!(
        first_upload(&server, &token, &other, 1, Body::from(vec![2])).await,
        409
    );

    // Legacy bytes are a recorded snapshot even when there is no object key.
    let legacy = vec![7_u8, 8];
    sqlx::query("UPDATE backups SET blob = $1")
        .bind(&legacy)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        first_upload(&server, &token, &verifier, 1, Body::from(vec![3])).await,
        409
    );
    let (old_blob, object): (Option<Vec<u8>>, Option<String>) =
        sqlx::query_as("SELECT blob, object_key FROM backups")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((old_blob, object), (Some(legacy), None));
}

#[sqlx::test]
async fn restore_refuses_an_empty_registration_without_revoking_its_device(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let username = "emptyrestore.36";
    let (device, token) = server.register(username).await;
    let (secret, verifier) = auth_secret(36);
    assert_eq!(
        server
            .post(
                "/v1/backup/setup",
                Some(&token),
                json!({"auth_hash": verifier})
            )
            .await
            .0,
        204
    );
    let restore = || {
        server.post("/v1/backup/restore", None, json!({
        "username": username, "auth": secret, "identity_key": STANDARD.encode(b"restore-identity")
    }))
    };
    assert_eq!(restore().await.0, 409);
    let (remaining,): (uuid::Uuid,) = sqlx::query_as("SELECT device_id FROM devices")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(remaining, device);
    assert_eq!(server.get("/v1/backup/key", Some(&token)).await.0, 200);
    assert_eq!(
        first_upload(&server, &token, &verifier, 1, Body::from(vec![5])).await,
        204
    );
    assert_eq!(restore().await.0, 200);
    assert_eq!(server.get("/v1/backup/key", Some(&token)).await.0, 401);
}

#[sqlx::test]
async fn competing_initial_uploads_keep_one_snapshot_and_one_charge(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (_, token) = server.register("racingcopy.33").await;
    let (_, verifier) = auth_secret(33);
    assert_eq!(
        server
            .post(
                "/v1/backup/setup",
                Some(&token),
                json!({"auth_hash": verifier})
            )
            .await
            .0,
        204
    );
    let one = vec![3_u8; 4];
    let two = vec![4_u8; 8];
    let at_body = std::sync::Arc::new(tokio::sync::Barrier::new(2));
    let staged_body = |bytes: Vec<u8>| {
        let at_body = at_body.clone();
        Body::from_stream(futures_util::stream::once(async move {
            // Both requests passed the first check before either can publish.
            at_body.wait().await;
            Ok::<_, std::io::Error>(axum::body::Bytes::from(bytes))
        }))
    };
    let (a, b) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(
            first_upload(
                &server,
                &token,
                &verifier,
                one.len(),
                staged_body(one.clone())
            ),
            first_upload(
                &server,
                &token,
                &verifier,
                two.len(),
                staged_body(two.clone())
            ),
        )
    })
    .await
    .unwrap();
    let winner = match (a, b) {
        (204, 409) => one,
        (409, 204) => two,
        result => panic!("expected exactly one first upload: {result:?}"),
    };
    assert_eq!(
        first_upload(&server, &token, &verifier, 1, Body::from(vec![5])).await,
        409
    );
    assert_eq!(
        server.raw("GET", "/v1/backup", &token, vec![]).await.1,
        winner
    );
    let (_, usage) = server.get("/v1/storage", Some(&token)).await;
    assert_eq!(usage["used_bytes"], winner.len());
    assert_eq!(usage["reserved_bytes"], 0);
    assert_eq!(stored_backups(&server).await.len(), 1);
}

#[sqlx::test]
async fn first_upload_rechecks_the_verifier_after_reading_the_body(pool: PgPool) {
    let server = std::sync::Arc::new(TestServer::start(pool.clone()).await);
    let (_, token) = server.register("slowfirst.34").await;
    let (_, verifier) = auth_secret(34);
    let (_, replacement) = auth_secret(35);
    assert_eq!(
        server
            .post(
                "/v1/backup/setup",
                Some(&token),
                json!({"auth_hash": verifier})
            )
            .await
            .0,
        204
    );
    let (reading, started) = tokio::sync::oneshot::channel();
    let (release, wait) = tokio::sync::oneshot::channel::<()>();
    let body = Body::from_stream(futures_util::stream::once(async move {
        let _ = reading.send(());
        let _ = wait.await;
        Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"first"))
    }));
    let request = tokio::spawn({
        let server = server.clone();
        let token = token.clone();
        async move { first_upload(&server, &token, &verifier, 5, body).await }
    });
    tokio::time::timeout(Duration::from_secs(5), started)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        server
            .post("/v1/backup/delete", Some(&token), json!({}))
            .await
            .0,
        204
    );
    assert_eq!(
        server
            .post(
                "/v1/backup/setup",
                Some(&token),
                json!({"auth_hash": replacement})
            )
            .await
            .0,
        204
    );
    release.send(()).unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), request)
            .await
            .unwrap()
            .unwrap(),
        409
    );
    assert_eq!(
        server.get("/v1/backup/key", Some(&token)).await.1,
        json!({"configured": true, "snapshot_recorded": false})
    );
    let (_, usage) = server.get("/v1/storage", Some(&token)).await;
    assert_eq!(usage["used_bytes"], 0);
    assert_eq!(usage["reserved_bytes"], 0);
}

#[sqlx::test]
async fn concurrent_first_setups_have_only_one_winner(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (_, original) = server.register("racing.01").await;
    let (_, started) = server.post("/v1/link/start", None, json!({})).await;
    let code = started["code"].as_str().unwrap();
    assert_eq!(
        server
            .post("/v1/link/approve", Some(&original), json!({ "code": code }))
            .await
            .0,
        204
    );
    let (_, linked) = server
        .post(
            "/v1/link/complete",
            None,
            json!({
                "code": code, "identity_key": STANDARD.encode(b"racing-device")
            }),
        )
        .await;
    let second = linked["token"].as_str().unwrap();
    let (_, first_hash) = auth_secret(21);
    let (_, second_hash) = auth_secret(22);
    let (first, second_result) = tokio::join!(
        server.put_json(
            "/v1/backup/key",
            &original,
            json!({ "auth_hash": first_hash })
        ),
        server.put_json(
            "/v1/backup/key",
            second,
            json!({ "auth_hash": second_hash })
        )
    );
    let mut statuses = [first.0, second_result.0];
    statuses.sort();
    assert_eq!(statuses, [204, 409]);
    let (_, state) = server.get("/v1/backup/key", Some(second)).await;
    assert_eq!(
        state,
        json!({ "configured": true, "snapshot_recorded": false })
    );
    let (hash,): (Vec<u8>,) = sqlx::query_as("SELECT auth_hash FROM backups")
        .fetch_one(&pool)
        .await
        .unwrap();
    let encoded = STANDARD.encode(hash);
    let (first_retry, second_retry) = tokio::join!(
        server.put_json(
            "/v1/backup/key",
            &original,
            json!({ "auth_hash": encoded.clone() })
        ),
        server.put_json("/v1/backup/key", second, json!({ "auth_hash": encoded }))
    );
    assert_eq!((first_retry.0, second_retry.0), (204, 204));
    let (count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM backups")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 1);
}

#[sqlx::test]
async fn revoked_device_cannot_create_a_backup_key_after_waiting(pool: PgPool) {
    let server = std::sync::Arc::new(TestServer::start(pool.clone()).await);
    let (device, token) = server.register("revoked.01").await;
    let mut blocker = pool.begin().await.unwrap();
    let (account,): (uuid::Uuid,) =
        sqlx::query_as("SELECT account_id FROM devices WHERE device_id = $1")
            .bind(device)
            .fetch_one(&mut *blocker)
            .await
            .unwrap();
    sqlx::query("SELECT 1 FROM accounts WHERE account_id = $1 FOR UPDATE")
        .bind(account)
        .execute(&mut *blocker)
        .await
        .unwrap();
    let (pid,): (i32,) = sqlx::query_as("SELECT pg_backend_pid()")
        .fetch_one(&mut *blocker)
        .await
        .unwrap();
    let (_, hash) = auth_secret(23);
    let task = {
        let server = server.clone();
        tokio::spawn(async move {
            server
                .put_json("/v1/backup/key", &token, json!({ "auth_hash": hash }))
                .await
                .0
        })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (waiting,): (bool,) = sqlx::query_as(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%SELECT account_id FROM accounts WHERE account_id%FOR NO KEY UPDATE%')"
            ).bind(pid).fetch_one(&pool).await.unwrap();
            if waiting { break; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("setup did not wait for the account lock");
    sqlx::query("DELETE FROM devices WHERE device_id = $1")
        .bind(device)
        .execute(&mut *blocker)
        .await
        .unwrap();
    blocker.commit().await.unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .unwrap()
            .unwrap(),
        401
    );
    let (exists,): (bool,) =
        sqlx::query_as("SELECT EXISTS(SELECT 1 FROM backups WHERE account_id = $1)")
            .bind(account)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!exists);
}

/// Backup objects in the blob store.
async fn stored_backups(server: &TestServer) -> Vec<String> {
    use futures_util::TryStreamExt;
    let store = server.state.blobs.clone().unwrap();
    let prefix = object_store::path::Path::from("backups");
    let mut keys: Vec<String> = store
        .list(Some(&prefix))
        .map_ok(|m| m.location.to_string())
        .try_collect()
        .await
        .unwrap();
    keys.sort();
    keys
}

#[sqlx::test]
async fn backups_live_in_the_blob_store_and_leave_with_the_account(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (_, token) = server.register("ann.01").await;
    let (_, hash) = auth_secret(1);
    server
        .put_json("/v1/backup/key", &token, json!({ "auth_hash": hash }))
        .await;

    // Bigger than the old 25 MB cap; a new upload replaces the old object.
    let big: Vec<u8> = (0..30 * 1024 * 1024).map(|i| (i % 249) as u8).collect();
    assert_eq!(
        server.raw("PUT", "/v1/backup", &token, big.clone()).await.0,
        204
    );
    let first = stored_backups(&server).await;
    assert_eq!(first.len(), 1);
    let (status, fetched) = server.raw("GET", "/v1/backup", &token, vec![]).await;
    assert_eq!(status, 200);
    assert!(fetched == big);
    assert_eq!(
        server.raw("PUT", "/v1/backup", &token, vec![9; 10]).await.0,
        204
    );
    let second = stored_backups(&server).await;
    assert_eq!(second.len(), 1);
    assert_ne!(first, second);
    assert_eq!(
        server.raw("GET", "/v1/backup", &token, vec![]).await.1,
        vec![9; 10]
    );

    // A new recovery key is refused; only explicit deletion removes it.
    let (_, other) = auth_secret(2);
    assert_eq!(
        server
            .put_json("/v1/backup/key", &token, json!({ "auth_hash": other }))
            .await
            .0,
        409
    );
    assert_eq!(stored_backups(&server).await, second);
    assert_eq!(
        server.raw("PUT", "/v1/backup", &token, vec![1]).await.0,
        204
    );
    server
        .post("/v1/backup/delete", Some(&token), json!({}))
        .await;
    assert!(stored_backups(&server).await.is_empty());

    // Deleting the account deletes its backup.
    server
        .put_json("/v1/backup/key", &token, json!({ "auth_hash": hash }))
        .await;
    assert_eq!(
        server.raw("PUT", "/v1/backup", &token, vec![2]).await.0,
        204
    );
    assert_eq!(stored_backups(&server).await.len(), 1);
    let (status, _) = server
        .post(
            "/v1/account/delete",
            Some(&token),
            json!({ "username": "ann.01" }),
        )
        .await;
    assert_eq!(status, 204);
    assert!(stored_backups(&server).await.is_empty());
}

#[sqlx::test]
async fn backups_kept_in_postgres_move_to_the_blob_store(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (_, token) = server.register("ann.01").await;
    let (_, hash) = auth_secret(1);
    server
        .put_json("/v1/backup/key", &token, json!({ "auth_hash": hash }))
        .await;
    // As stored before migration 0010.
    let db = server.state.db.clone().unwrap();
    sqlx::query("UPDATE backups SET blob = $1")
        .bind(vec![7u8; 100])
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(server.raw("GET", "/v1/backup", &token, vec![]).await.0, 404);
    let store = server.state.blobs.clone().unwrap();
    chat_server::backup::move_to_store(&db, &store)
        .await
        .unwrap();
    chat_server::backup::move_to_store(&db, &store)
        .await
        .unwrap();
    assert_eq!(stored_backups(&server).await.len(), 1);
    let (status, fetched) = server.raw("GET", "/v1/backup", &token, vec![]).await;
    assert_eq!(status, 200);
    assert_eq!(fetched, vec![7u8; 100]);
    let (left,): (i64,) = sqlx::query_as("SELECT count(*) FROM backups WHERE blob IS NOT NULL")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(left, 0);
}
