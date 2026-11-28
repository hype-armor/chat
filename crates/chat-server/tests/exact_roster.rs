//! WebSocket and PostgreSQL coverage for opt-in application send fencing.
mod support;

use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use chat_core::{
    client::Client as MlsClient,
    mls::{Device, JoinPackage},
};
use chat_proto::{
    PROTOCOL_VERSION,
    v1::{
        Authenticate, Content, ContentType, Envelope, SendEnvelope, SendResult, Text, client_frame,
        content, server_frame,
    },
};
use chat_server::limits::Limits;
use sqlx::{PgPool, Postgres, Transaction};
use support::{Client, TestServer};
use uuid::Uuid;

fn ids(devices: &[Uuid]) -> Vec<Vec<u8>> {
    devices.iter().map(|d| d.as_bytes().to_vec()).collect()
}

fn request(group: &[u8], kind: ContentType, epoch: u64, to: &[Uuid]) -> SendEnvelope {
    SendEnvelope {
        envelope: Some(Envelope {
            version: PROTOCOL_VERSION,
            conversation_id: group.to_vec(),
            content_type: kind.into(),
            epoch,
            message_id: Uuid::new_v4().into_bytes().to_vec(),
            ciphertext: vec![42],
        }),
        recipient_devices: ids(to),
        silent: true,
        ..Default::default()
    }
}

fn exact(group: &[u8], epoch: u64, to: &[Uuid]) -> SendEnvelope {
    SendEnvelope {
        require_exact_roster: true,
        ..request(group, ContentType::Application, epoch, to)
    }
}

async fn send(client: &mut Client, req: SendEnvelope) -> Result<SendResult, u32> {
    let id = client.send_frame(client_frame::Body::Send(req)).await;
    read_result(client, id).await
}

fn accepted(result: Result<SendResult, u32>) {
    let result = result.unwrap();
    assert!(
        result.accepted && !result.roster_conflict && !result.epoch_conflict,
        "{result:?}"
    );
}

fn conflict(result: Result<SendResult, u32>) {
    let result = result.unwrap();
    assert!(
        !result.accepted && result.roster_conflict && !result.epoch_conflict,
        "{result:?}"
    );
}

async fn claims(pool: &PgPool, sender: Uuid, to: &[Uuid]) {
    sqlx::query(
        "INSERT INTO key_package_claims (claimer_device_id, claimed_device_id)
         SELECT $1, d FROM UNNEST($2::uuid[]) AS d",
    )
    .bind(sender)
    .bind(to)
    .execute(pool)
    .await
    .unwrap();
}

async fn queued(pool: &PgPool, req: &SendEnvelope) -> Vec<Uuid> {
    sqlx::query_scalar(
        "SELECT recipient_device_id FROM queued_envelopes WHERE message_id = $1
         ORDER BY recipient_device_id",
    )
    .bind(&req.envelope.as_ref().unwrap().message_id)
    .fetch_all(pool)
    .await
    .unwrap()
}

async fn queue_id(pool: &PgPool, req: &SendEnvelope, recipient: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT queue_id FROM queued_envelopes WHERE message_id = $1 AND recipient_device_id = $2",
    )
    .bind(&req.envelope.as_ref().unwrap().message_id)
    .bind(recipient)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn budget(pool: &PgPool, sender: Uuid) -> i64 {
    sqlx::query_scalar("SELECT COALESCE(sum(count), 0) FROM rate_limits WHERE key = $1")
        .bind(format!("send-bytes:{sender}"))
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test]
async fn authenticates_capability_and_bootstraps_from_a_real_mls_welcome(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (alice, token) = server.register("alice.10").await;
    let (bob, _) = server.register("bobby.10").await;
    let (sibling, _) = server.register("sibling.10").await;
    sqlx::query("UPDATE devices SET account_id = (SELECT account_id FROM devices WHERE device_id = $1) WHERE device_id = $2")
        .bind(alice).bind(sibling).execute(&pool).await.unwrap();
    let (socket, _) = tokio_tungstenite::connect_async(&server.ws_url)
        .await
        .unwrap();
    let mut ws = Client::new(socket);
    let auth = ws
        .request(client_frame::Body::Authenticate(Authenticate {
            token: token.clone(),
        }))
        .await;
    assert!(
        matches!(auth.body, Some(server_frame::Body::AuthResult(result)) if result.exact_roster_sends)
    );

    let mut alice_mls = MlsClient::new(Device::new(b"alice").unwrap());
    let mut bob_mls = MlsClient::new(Device::new(b"bob").unwrap());
    let mut sibling_mls = MlsClient::new(Device::new(b"sibling").unwrap());
    let bob_key = bob_mls.key_packages(1).unwrap().remove(0);
    let sibling_key = sibling_mls.key_packages(1).unwrap().remove(0);
    let started = alice_mls
        .start_conversation(
            &[
                JoinPackage {
                    identity: b"bob",
                    key_package: &bob_key,
                },
                JoinPackage {
                    identity: b"sibling",
                    key_package: &sibling_key,
                },
            ],
            Uuid::new_v4().into_bytes().to_vec(),
        )
        .unwrap();
    let group = &started.conversation_id;
    let epoch = started.welcome.epoch;
    assert_eq!(epoch, 1);
    bob_mls.receive(&started.welcome).unwrap();
    sibling_mls.receive(&started.welcome).unwrap();
    claims(&pool, alice, &[bob, sibling]).await;
    accepted(
        send(
            &mut ws,
            SendEnvelope {
                envelope: Some(started.welcome),
                recipient_devices: ids(&[bob, sibling]),
                ..Default::default()
            },
        )
        .await,
    );
    let (status, _) = server
        .post(
            "/v1/groups/epoch",
            Some(&token),
            serde_json::json!({"group_id": STANDARD.encode(group)}),
        )
        .await;
    assert_eq!(
        status, 404,
        "an initial welcome is not a recoverable commit"
    );

    let original_budget = budget(&pool, alice).await;
    for recipients in [
        vec![bob],
        vec![alice, bob, sibling],
        vec![bob, sibling, Uuid::new_v4()],
        vec![],
    ] {
        let invalid = exact(group, epoch, &recipients);
        conflict(send(&mut ws, invalid.clone()).await);
        assert!(queued(&pool, &invalid).await.is_empty());
    }
    assert_eq!(
        send(&mut ws, exact(group, epoch, &[bob, bob, sibling])).await,
        Err(400)
    );
    assert_eq!(budget(&pool, alice).await, original_budget);

    // Ordinary sends do not use the epoch or exact roster check.
    let subset = request(group, ContentType::Application, 0, &[bob]);
    accepted(send(&mut ws, subset.clone()).await);
    assert_eq!(queued(&pool, &subset).await, [bob]);

    let mut required = [bob, sibling];
    required.sort_unstable();
    let mut app = exact(group, epoch, &[required[1], required[0]]);
    app.envelope = Some(
        alice_mls
            .send(
                group,
                &Content {
                    body: Some(content::Body::Text(Text {
                        body: "opaque".into(),
                    })),
                    ..Default::default()
                },
                Uuid::new_v4().into_bytes().to_vec(),
            )
            .unwrap(),
    );
    accepted(send(&mut ws, app.clone()).await);
    assert_eq!(queued(&pool, &app).await, required);
    bob_mls.receive(app.envelope.as_ref().unwrap()).unwrap();
    sibling_mls.receive(app.envelope.as_ref().unwrap()).unwrap();

    let removed = alice_mls
        .remove_members(group, &[b"bob"], Uuid::new_v4().into_bytes().to_vec())
        .unwrap();
    assert_eq!(removed.commit.epoch, 1);
    accepted(
        send(
            &mut ws,
            SendEnvelope {
                envelope: Some(removed.commit),
                recipient_devices: ids(&[bob, sibling]),
                members: ids(&[alice, sibling]),
                ..Default::default()
            },
        )
        .await,
    );
    let (status, state) = server
        .post(
            "/v1/groups/epoch",
            Some(&token),
            serde_json::json!({"group_id": STANDARD.encode(group)}),
        )
        .await;
    assert_eq!(status, 200, "{state}");
    assert_eq!(state["epoch"], 2);
    assert_eq!(
        state["last_commit_hash"],
        STANDARD.encode(removed.commit_hash)
    );
    conflict(send(&mut ws, exact(group, 1, &[sibling])).await);
    accepted(send(&mut ws, exact(group, 2, &[sibling])).await);
}

#[sqlx::test]
async fn queue_caps_do_not_split_exact_fanout_or_trim_other_queues(pool: PgPool) {
    let server = TestServer::start_with_limits(
        pool.clone(),
        Limits {
            queue_rows_per_device: 1,
            ..Limits::default()
        },
    )
    .await;
    let (alice, alice_token) = server.register("alice.10").await;
    let (bob, bob_token) = server.register("bobby.10").await;
    let (carol, _) = server.register("carol.10").await;
    let group = b"queue-cap";
    server.admit(group, &[alice, bob, carol]).await;
    let mut alice_ws = server.connect(&alice_token).await;
    let mut bob_ws = server.connect(&bob_token).await;
    let unread = request(group, ContentType::Application, 1, &[alice]);
    accepted(send(&mut bob_ws, unread.clone()).await);
    let commit = request(group, ContentType::Handshake, 1, &[bob, carol]);
    accepted(send(&mut alice_ws, commit.clone()).await);
    let drain = |device: Uuid| {
        sqlx::query("DELETE FROM queued_envelopes WHERE recipient_device_id = $1")
            .bind(device)
            .execute(&pool)
    };
    drain(bob).await.unwrap();
    let want = exact(group, 2, &[bob, carol]);
    let before = budget(&pool, alice).await;
    assert!(matches!(send(&mut alice_ws, want.clone()).await, Err(429)));
    assert_eq!(budget(&pool, alice).await, before);
    assert!(queued(&pool, &want).await.is_empty());
    assert_eq!(queued(&pool, &commit).await, [carol]);
    assert_eq!(queued(&pool, &unread).await, [alice]);

    drain(carol).await.unwrap();
    accepted(send(&mut alice_ws, want.clone()).await);
    let mut required = [bob, carol];
    required.sort_unstable();
    assert_eq!(queued(&pool, &want).await, required);
    assert_eq!(queued(&pool, &unread).await, [alice]);
}

#[sqlx::test]
async fn missing_epoch_fails_closed_even_after_an_existing_groups_welcome(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (alice, token) = server.register("alice.10").await;
    let (bob, _) = server.register("bobby.10").await;
    let (carol, _) = server.register("carol.10").await;
    let group = b"preexisting";
    server.admit(group, &[alice, bob]).await;
    let mut ws = server.connect(&token).await;
    claims(&pool, alice, &[bob]).await;
    accepted(
        send(
            &mut ws,
            request(b"legacy-welcome", ContentType::Welcome, 0, &[bob]),
        )
        .await,
    );
    conflict(send(&mut ws, exact(b"legacy-welcome", 0, &[bob])).await);
    let original_budget = budget(&pool, alice).await;
    let want = exact(group, 1, &[bob]);
    conflict(send(&mut ws, want.clone()).await);
    assert!(queued(&pool, &want).await.is_empty());
    assert_eq!(budget(&pool, alice).await, original_budget);
    claims(&pool, alice, &[carol]).await;
    accepted(send(&mut ws, request(group, ContentType::Welcome, 1, &[carol])).await);
    conflict(send(&mut ws, exact(group, 1, &[bob, carol])).await);
    accepted(
        send(
            &mut ws,
            request(group, ContentType::Handshake, 1, &[bob, carol]),
        )
        .await,
    );
    conflict(send(&mut ws, exact(group, 1, &[bob, carol])).await);
    accepted(send(&mut ws, exact(group, 2, &[bob, carol])).await);
}

async fn hold_device(pool: &PgPool, device: Uuid) -> Transaction<'_, Postgres> {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT device_id FROM devices WHERE device_id = $1 FOR UPDATE")
        .bind(device)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

async fn wait_for_group_lock(pool: &PgPool, group: &[u8]) {
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let unlocked: bool = sqlx::query_scalar(
                "SELECT pg_try_advisory_xact_lock(hashtextextended('delivery:' || encode($1, 'hex'), 1))",
            )
            .bind(group)
            .fetch_one(pool)
            .await
            .unwrap();
            if !unlocked {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("first sender must hold the conversation lock while it waits for the device");
}

#[sqlx::test]
async fn commit_add_commit_remove_and_standalone_welcome_serialize_in_both_orders(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (alice, alice_token) = server.register("alice.10").await;
    let (bob, bob_token) = server.register("bobby.10").await;
    let (carol, _) = server.register("carol.10").await;
    let (david, _) = server.register("david.10").await;
    let mut mutation_ws = server.connect(&alice_token).await;
    let mut app_ws = server.connect(&bob_token).await;

    for kind in ["add", "remove", "welcome"] {
        for exact_first in [false, true] {
            let group = format!("{kind}-{exact_first}");
            let group = group.as_bytes();
            server.admit(group, &[alice, bob, carol]).await;
            accepted(
                send(
                    &mut mutation_ws,
                    request(group, ContentType::Handshake, 1, &[bob, carol]),
                )
                .await,
            );
            let app = exact(group, 2, &[alice, carol]);
            let mut mutation = request(group, ContentType::Handshake, 2, &[bob, carol]);
            match kind {
                "add" => {
                    // The claim can be reused across these two independent groups.
                    if !exact_first {
                        claims(&pool, alice, &[david]).await;
                    }
                    mutation.members = ids(&[alice, bob, carol, david]);
                    mutation.welcome = request(group, ContentType::Welcome, 2, &[david]).envelope;
                    mutation.welcome_recipients = ids(&[david]);
                }
                "remove" => mutation.members = ids(&[alice, bob]),
                "welcome" => {
                    // Standalone welcome does not advance the epoch. Its new
                    // device alone is enough to conflict with the stale send.
                    mutation = request(group, ContentType::Welcome, 99, &[david]);
                }
                _ => unreachable!(),
            }
            let blocked = hold_device(&pool, alice).await;
            let first = if exact_first {
                &mut app_ws
            } else {
                &mut mutation_ws
            };
            let first_id = first
                .send_frame(client_frame::Body::Send(if exact_first {
                    app.clone()
                } else {
                    mutation.clone()
                }))
                .await;
            wait_for_group_lock(&pool, group).await;
            let second = if exact_first {
                &mut mutation_ws
            } else {
                &mut app_ws
            };
            let second_id = second
                .send_frame(client_frame::Body::Send(if exact_first {
                    mutation.clone()
                } else {
                    app.clone()
                }))
                .await;
            blocked.commit().await.unwrap();
            let (app_id, mutation_id) = if exact_first {
                (first_id, second_id)
            } else {
                (second_id, first_id)
            };
            accepted(read_result(&mut mutation_ws, mutation_id).await);
            let app_result = read_result(&mut app_ws, app_id).await;
            if exact_first {
                accepted(app_result);
                let mut expected = [alice, carol];
                expected.sort_unstable();
                assert_eq!(queued(&pool, &app).await, expected);
                if kind != "welcome" {
                    assert!(
                        queue_id(&pool, &app, carol).await
                            < queue_id(&pool, &mutation, carol).await
                    );
                }
            } else {
                conflict(app_result);
                assert!(queued(&pool, &app).await.is_empty());
            }
            if kind == "welcome" {
                accepted(send(&mut mutation_ws, exact(group, 2, &[bob, carol, david])).await);
            }
        }
    }
}

async fn read_result(client: &mut Client, id: u64) -> Result<SendResult, u32> {
    loop {
        let frame = client
            .next_frame(Duration::from_secs(5))
            .await
            .expect("send reply");
        if frame.request_id == id {
            return match frame.body {
                Some(server_frame::Body::SendResult(result)) => Ok(result),
                Some(server_frame::Body::Error(err)) => Err(err.code),
                body => panic!("unexpected reply: {body:?}"),
            };
        }
    }
}

#[sqlx::test]
async fn account_cascade_locks_devices_in_delivery_order(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (alice, alice_token) = server.register("alice.10").await;
    let (bob, bob_token) = server.register("bobby.10").await;
    let (sibling, sibling_token) = server.register("sibling.10").await;
    sqlx::query("UPDATE devices SET account_id = (SELECT account_id FROM devices WHERE device_id = $1) WHERE device_id = $2")
        .bind(bob).bind(sibling).execute(&pool).await.unwrap();
    let group = b"account-cascade";
    server.admit(group, &[alice, bob, sibling]).await;
    let mut ws = server.connect(&alice_token).await;
    accepted(
        send(
            &mut ws,
            request(group, ContentType::Handshake, 1, &[bob, sibling]),
        )
        .await,
    );

    let (first, last) = (bob.min(sibling), bob.max(sibling));
    // Stop the handler after token authentication. The token check itself
    // updates its device, so only lock that device after the handler waits.
    let mut account_gate = pool.begin().await.unwrap();
    sqlx::query("SELECT a.account_id FROM accounts a JOIN devices d USING (account_id) WHERE d.device_id = $1 FOR NO KEY UPDATE OF a")
        .bind(first).execute(&mut *account_gate).await.unwrap();
    let stale = exact(group, 2, &[bob, sibling]);
    let last_token = if last == bob {
        &bob_token
    } else {
        &sibling_token
    };
    let delete = server.post(
        "/v1/account/delete",
        Some(last_token),
        serde_json::json!({"username": "bobby.10"}),
    );
    let race = async {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let waiting: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                     AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE OF a%')",
                )
                .fetch_one(&pool)
                .await
                .unwrap();
                if waiting {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await.expect("account delete must wait after authentication");
        let blocked = hold_device(&pool, last).await;
        account_gate.commit().await.unwrap();
        // The account delete must acquire the lower UUID before it waits on
        // the other device, irrespective of which device authenticated it.
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match sqlx::query(
                    "SELECT device_id FROM devices WHERE device_id = $1 FOR UPDATE NOWAIT",
                )
                .bind(first)
                .execute(&pool)
                .await
                {
                    Ok(_) => tokio::time::sleep(Duration::from_millis(10)).await,
                    Err(sqlx::Error::Database(err)) if err.code().as_deref() == Some("55P03") => {
                        break;
                    }
                    Err(err) => panic!("unexpected device lock error: {err}"),
                }
            }
        })
        .await
        .expect("account delete must take the lower UUID first");
        let id = ws.send_frame(client_frame::Body::Send(stale.clone())).await;
        wait_for_group_lock(&pool, group).await;
        blocked.commit().await.unwrap();
        conflict(read_result(&mut ws, id).await);
    };
    let ((status, reply), ()) = tokio::join!(delete, race);
    assert_eq!(status, 204, "{reply}");
    assert!(queued(&pool, &stale).await.is_empty());
    accepted(send(&mut ws, exact(group, 2, &[])).await);
}

#[sqlx::test]
async fn device_cascade_does_not_turn_an_exact_send_into_a_subset_send(pool: PgPool) {
    let server = TestServer::start(pool.clone()).await;
    let (alice, alice_token) = server.register("alice.10").await;
    let (bob, _) = server.register("bobby.10").await;
    let (carol, _) = server.register("carol.10").await;
    let mut ws = server.connect(&alice_token).await;
    let group = b"cascade";
    server.admit(group, &[alice, bob, carol]).await;
    accepted(
        send(
            &mut ws,
            request(group, ContentType::Handshake, 1, &[bob, carol]),
        )
        .await,
    );

    let mut deletion = hold_device(&pool, carol).await;
    let stale = exact(group, 2, &[bob, carol]);
    let id = ws.send_frame(client_frame::Body::Send(stale.clone())).await;
    wait_for_group_lock(&pool, group).await;
    sqlx::query("DELETE FROM devices WHERE device_id = $1")
        .bind(carol)
        .execute(&mut *deletion)
        .await
        .unwrap();
    deletion.commit().await.unwrap();
    conflict(read_result(&mut ws, id).await);
    assert!(queued(&pool, &stale).await.is_empty());

    let subset = request(group, ContentType::Application, 0, &[bob, carol]);
    accepted(send(&mut ws, subset.clone()).await);
    assert_eq!(queued(&pool, &subset).await, [bob]);
    accepted(send(&mut ws, exact(group, 2, &[bob])).await);
    let mut removal = request(group, ContentType::Handshake, 2, &[bob]);
    removal.members = ids(&[alice]);
    accepted(send(&mut ws, removal).await);
    accepted(send(&mut ws, exact(group, 3, &[])).await);
}
