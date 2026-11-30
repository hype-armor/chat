//! Linked devices (ADR-0019).
mod support;

use std::time::Duration;

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use chat_proto::{
    PROTOCOL_VERSION,
    v1::{ContentType, Envelope, SendEnvelope, client_frame, server_frame},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use support::TestServer;
use uuid::Uuid;

fn key() -> String {
    STANDARD.encode(b"linked-device-key")
}

async fn link_code(server: &TestServer) -> String {
    let (status, body) = server.post("/v1/link/start", None, json!({})).await;
    assert_eq!(status, 200, "{body}");
    body["code"].as_str().unwrap().to_owned()
}

async fn wait_for_blocked_query(pool: &PgPool, query: &str) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let blocked: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                 WHERE datname = current_database() AND wait_event_type = 'Lock'
                 AND strpos(query, $1) > 0)",
            )
            .bind(query)
            .fetch_one(pool)
            .await
            .unwrap();
            if blocked {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("query did not wait on a lock: {query}"));
}

fn code_hash(code: &str) -> Vec<u8> {
    Sha256::digest(URL_SAFE_NO_PAD.decode(code).unwrap()).to_vec()
}

/// Links a new device to the account of `token`; returns (device, token).
async fn link(server: &TestServer, token: &str) -> (Uuid, String) {
    let code = link_code(server).await;
    let (status, _) = server
        .post("/v1/link/approve", Some(token), json!({ "code": code }))
        .await;
    assert_eq!(status, 204);
    let (status, body) = server
        .post(
            "/v1/link/complete",
            None,
            json!({ "code": code, "identity_key": key() }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    (
        body["device_id"].as_str().unwrap().parse().unwrap(),
        body["token"].as_str().unwrap().to_owned(),
    )
}

#[sqlx::test]
async fn linking_a_device_by_code(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (_, token) = server.register("u5550006001.10").await;
    let account = |body: &Value| body["account_id"].as_str().unwrap().to_owned();
    let (_, me) = server
        .post(
            "/v1/lookup",
            Some(&token),
            json!({ "username": "u5550006001.10" }),
        )
        .await;

    let code = link_code(&server).await;
    let complete = json!({ "code": code, "identity_key": key() });
    // Nothing happens until a signed-in device approves the code.
    let (status, _) = server
        .post("/v1/link/complete", None, complete.clone())
        .await;
    assert_eq!(status, 409);
    let (status, _) = server
        .post("/v1/link/approve", None, json!({ "code": code }))
        .await;
    assert_eq!(status, 401);
    let (status, _) = server
        .post("/v1/link/approve", Some(&token), json!({ "code": code }))
        .await;
    assert_eq!(status, 204);
    let (status, _) = server
        .post("/v1/link/approve", Some(&token), json!({ "code": code }))
        .await;
    assert_eq!(status, 409, "approving twice");
    let (_, body) = server
        .post("/v1/link/status", Some(&token), json!({ "code": code }))
        .await;
    assert_eq!(body["device_id"], Value::Null);

    let (status, linked) = server
        .post("/v1/link/complete", None, complete.clone())
        .await;
    assert_eq!(status, 200, "{linked}");
    assert_eq!(account(&linked), account(&me));
    assert_eq!(linked["username"], "u5550006001.10");
    let (_, body) = server
        .post("/v1/link/status", Some(&token), json!({ "code": code }))
        .await;
    assert_eq!(body["device_id"], linked["device_id"]);
    // A code links one device only.
    let (status, _) = server.post("/v1/link/complete", None, complete).await;
    assert_eq!(status, 404);

    // Another account cannot see the link.
    let (_, other) = server.register("u5550006002.10").await;
    let (status, _) = server
        .post("/v1/link/status", Some(&other), json!({ "code": code }))
        .await;
    assert_eq!(status, 404);

    // Expired and malformed codes.
    let code = link_code(&server).await;
    sqlx::query("UPDATE link_requests SET expires_at = now() - interval '1 second'")
        .execute(server.state.db.as_ref().unwrap())
        .await
        .unwrap();
    let (status, _) = server
        .post("/v1/link/approve", Some(&token), json!({ "code": code }))
        .await;
    assert_eq!(status, 404);
    let (status, _) = server
        .post("/v1/link/approve", Some(&token), json!({ "code": "nope" }))
        .await;
    assert_eq!(status, 400);
}

#[sqlx::test]
async fn cancellation_fences_an_approved_link(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (_, token) = server.register("u5550006013.10").await;
    let code = link_code(&server).await;
    let request = json!({ "code": code });
    let complete = json!({ "code": code, "identity_key": key() });
    assert_eq!(
        server
            .post("/v1/link/approve", Some(&token), request.clone())
            .await
            .0,
        204
    );

    for _ in 0..2 {
        let (status, body) = server.post("/v1/link/cancel", None, request.clone()).await;
        assert_eq!((status, body), (200, json!("cancelled")));
        assert_eq!(
            server
                .post("/v1/link/complete", None, complete.clone())
                .await
                .0,
            404
        );
        assert_eq!(
            server
                .post("/v1/link/approve", Some(&token), request.clone())
                .await
                .0,
            409
        );
    }
    let (status, body) = server.post("/v1/link/status", Some(&token), request).await;
    assert_eq!(status, 409);
    assert_eq!(body["error"], "the new device cancelled linking");
    let (_, devices) = server.get("/v1/devices", Some(&token)).await;
    assert_eq!(devices["devices"].as_array().unwrap().len(), 1);
}

#[sqlx::test]
async fn cancellation_discloses_committed_link_without_undoing_it(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (_, token) = server.register("u5550006014.10").await;
    let code = link_code(&server).await;
    let request = json!({ "code": code });
    assert_eq!(
        server
            .post("/v1/link/approve", Some(&token), request.clone())
            .await
            .0,
        204
    );
    // Pause completion at the account lock, after it has locked the link row.
    let mut held = pool.begin().await.unwrap();
    sqlx::query("SELECT account_id FROM accounts FOR UPDATE")
        .fetch_one(&mut *held)
        .await
        .unwrap();
    let complete = server.post(
        "/v1/link/complete",
        None,
        json!({ "code": code, "identity_key": key() }),
    );
    let cancel = async {
        wait_for_blocked_query(&pool, "SELECT username FROM accounts WHERE account_id").await;
        let release = async {
            wait_for_blocked_query(&pool, "SELECT device_id FROM link_requests").await;
            held.commit().await.unwrap();
        };
        let (reply, ()) = tokio::join!(
            server.post("/v1/link/cancel", None, request.clone()),
            release
        );
        reply
    };
    let ((status, linked), cancel_reply) = tokio::join!(complete, cancel);
    assert_eq!(status, 200, "{linked}");
    assert_eq!(cancel_reply, (200, json!("completed")));
    let (_, devices) = server.get("/v1/devices", Some(&token)).await;
    assert_eq!(devices["devices"].as_array().unwrap().len(), 2);
    assert_eq!(
        server.get("/v1/devices", linked["token"].as_str()).await.0,
        200
    );

    // A missing outcome record cannot establish that a registration never happened.
    sqlx::query("DELETE FROM link_requests")
        .execute(&pool)
        .await
        .unwrap();
    let (status, body) = server.post("/v1/link/cancel", None, request).await;
    assert_eq!((status, body), (200, json!("unknown")));
}

#[sqlx::test]
async fn cancel_fences_legacy_completion_already_waiting_on_the_row(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (_, token) = server.register("u5550006015.10").await;
    let code = link_code(&server).await;
    let request = json!({ "code": code });
    assert_eq!(
        server
            .post("/v1/link/approve", Some(&token), request.clone())
            .await
            .0,
        204
    );
    let hash = code_hash(&code);
    let mut held = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM link_requests WHERE code_hash = $1 FOR UPDATE")
        .bind(&hash)
        .fetch_one(&mut *held)
        .await
        .unwrap();

    let legacy_and_approval = async {
        wait_for_blocked_query(&pool, "SELECT device_id FROM link_requests").await;
        let legacy = async {
            let mut tx = pool.begin().await.unwrap();
            // The old binary has no additional predicate or knowledge of cancellation.
            let row = sqlx::query(
                "/* legacy completion */ SELECT l.account_id, l.device_id, a.username FROM link_requests l
                 LEFT JOIN accounts a USING (account_id)
                 WHERE l.code_hash = $1 AND l.expires_at > now() FOR UPDATE OF l",
            )
            .bind(&hash)
            .fetch_optional(&mut *tx)
            .await
            .unwrap();
            assert!(row.is_none(), "the old relay must not see a live code");
            tx.rollback().await.unwrap();
        };
        let release = async {
            wait_for_blocked_query(&pool, "/* legacy completion */").await;
            wait_for_blocked_query(&pool, "SELECT account_id FROM link_requests").await;
            held.commit().await.unwrap();
        };
        let ((), approval, ()) = tokio::join!(
            legacy,
            server.post("/v1/link/approve", Some(&token), request.clone()),
            release
        );
        approval
    };
    let (cancel, (status, approval)) = tokio::join!(
        server.post("/v1/link/cancel", None, request.clone()),
        legacy_and_approval
    );
    assert_eq!(cancel, (200, json!("cancelled")));
    assert_eq!(status, 409);
    assert_eq!(approval["error"], "this code was cancelled");
}

#[sqlx::test]
async fn approval_rechecks_expiry_after_waiting_for_the_link_lock(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (_, token) = server.register("u5550006016.10").await;
    let code = link_code(&server).await;
    let hash = code_hash(&code);
    let mut held = pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM link_requests WHERE code_hash = $1 FOR UPDATE")
        .bind(&hash)
        .fetch_one(&mut *held)
        .await
        .unwrap();
    let expire = async {
        wait_for_blocked_query(&pool, "SELECT account_id FROM link_requests").await;
        sqlx::query("UPDATE link_requests SET expires_at = '-infinity' WHERE code_hash = $1")
            .bind(&hash)
            .execute(&mut *held)
            .await
            .unwrap();
        held.commit().await.unwrap();
    };
    let ((status, body), ()) = tokio::join!(
        server.post("/v1/link/approve", Some(&token), json!({ "code": code })),
        expire
    );
    assert_eq!(status, 404);
    assert_eq!(body["error"], "unknown or expired link code");
}

#[sqlx::test]
async fn listing_and_removing_devices(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (first, token) = server.register("u5550006011.10").await;
    let (second, second_token) = link(&server, &token).await;
    let (stranger, stranger_token) = server.register("u5550006012.10").await;

    let (_, body) = server.get("/v1/devices", Some(&token)).await;
    let devices = body["devices"].as_array().unwrap();
    let ids: Vec<&str> = devices
        .iter()
        .map(|d| d["device_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, [first.to_string(), second.to_string()]);
    assert_eq!(devices[0]["current"], true);
    assert_eq!(devices[1]["current"], false);
    assert!(devices[0]["added_on"].as_str().unwrap().len() == 10);

    let remove = |id: Uuid| json!({ "device_id": id });
    let (status, _) = server
        .post("/v1/devices/remove", Some(&token), remove(first))
        .await;
    assert_eq!(status, 400, "not this device");
    let (status, _) = server
        .post("/v1/devices/remove", Some(&stranger_token), remove(second))
        .await;
    assert_eq!(status, 404, "not someone else's");

    // A removed device's open connection closes and its token stops working.
    let mut ws = server.connect(&second_token).await;
    let (status, _) = server
        .post("/v1/devices/remove", Some(&token), remove(second))
        .await;
    assert_eq!(status, 204);
    assert!(ws.closed().await, "socket of the removed device stays open");
    let (status, _) = server.get("/v1/devices", Some(&second_token)).await;
    assert_eq!(status, 401);
    let (_, body) = server.get("/v1/devices", Some(&token)).await;
    assert_eq!(body["devices"].as_array().unwrap().len(), 1);
    let _ = stranger;
}

#[sqlx::test]
async fn sends_skip_removed_devices(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (alice, alice_token) = server.register("u5550006021.10").await;
    let (bob, bob_token) = server.register("u5550006022.10").await;
    let (bob2, _) = link(&server, &bob_token).await;
    server.admit(b"c", &[alice, bob, bob2]).await;
    let (status, _) = server
        .post(
            "/v1/devices/remove",
            Some(&bob_token),
            json!({ "device_id": bob2 }),
        )
        .await;
    assert_eq!(status, 204);

    // Alice hasn't seen the removal commit yet and still sends to bob2.
    let mut a = server.connect(&alice_token).await;
    let mut b = server.connect(&bob_token).await;
    let send = |content_type: ContentType| {
        client_frame::Body::Send(SendEnvelope {
            envelope: Some(Envelope {
                version: PROTOCOL_VERSION,
                conversation_id: b"c".to_vec(),
                epoch: 0,
                content_type: content_type.into(),
                ciphertext: b"x".to_vec(),
                message_id: Uuid::new_v4().as_bytes().to_vec(),
            }),
            recipient_devices: vec![bob.as_bytes().to_vec(), bob2.as_bytes().to_vec()],
            ..Default::default()
        })
    };
    match a.request(send(ContentType::Application)).await.body {
        Some(server_frame::Body::SendResult(r)) => assert!(r.accepted),
        other => panic!("{other:?}"),
    }
    let frame = b
        .next_frame(Duration::from_secs(5))
        .await
        .expect("delivery");
    assert!(matches!(frame.body, Some(server_frame::Body::Deliver(_))));
    // Welcomes must still go to real devices.
    match a.request(send(ContentType::Welcome)).await.body {
        Some(server_frame::Body::Error(e)) => assert_eq!(e.code, 400),
        other => panic!("{other:?}"),
    }
}

#[sqlx::test]
async fn members_learn_each_others_devices(pool: PgPool) {
    let server = TestServer::start(pool).await;
    let (alice, alice_token) = server.register("alice.01").await;
    let (bob, bob_token) = server.register("bob.01").await;
    let (bob2, _) = link(&server, &bob_token).await;
    let (carol, _) = server.register("carol.01").await;
    server.admit(b"g", &[alice, bob]).await;
    let account = |token: String, username: &'static str| {
        let server = &server;
        async move {
            let (_, found) = server
                .post("/v1/lookup", Some(&token), json!({ "username": username }))
                .await;
            found["account_id"].as_str().unwrap().to_owned()
        }
    };
    let (bob_account, carol_account) = (
        account(alice_token.clone(), "bob.01").await,
        account(alice_token.clone(), "carol.01").await,
    );

    // All of Bob's devices, including the new one that isn't in their
    // conversation yet. (After a restore, a contact's only device is in none.)
    let ask = json!({ "account_ids": [bob_account, carol_account] });
    let (status, body) = server
        .post("/v1/devices/of", Some(&alice_token), ask.clone())
        .await;
    assert_eq!(status, 200, "{body}");
    let bobs: Vec<&str> = body["devices"][&bob_account]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d.as_str().unwrap())
        .collect();
    assert_eq!(bobs, [bob.to_string(), bob2.to_string()]);
    assert_eq!(body["devices"][&carol_account].as_array().unwrap().len(), 1);
    assert_eq!(server.post("/v1/devices/of", None, ask).await.0, 401);

    // A deleted account disappears from the answer.
    let (status, _) = server
        .post(
            "/v1/account/delete",
            Some(&bob_token),
            json!({ "username": "bob.01" }),
        )
        .await;
    assert_eq!(status, 204);
    let (_, body) = server
        .post(
            "/v1/devices/of",
            Some(&alice_token),
            json!({ "account_ids": [bob_account] }),
        )
        .await;
    assert_eq!(body["devices"], json!({}));
    let _ = carol;
}
