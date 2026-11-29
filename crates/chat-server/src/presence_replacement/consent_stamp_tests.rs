//! Legacy consent provenance is unknown until a fresh replacement is accepted.
use super::*;

#[sqlx::test(migrations = "./migrations")]
async fn unstamped_legacy_result_fails_closed_and_keeps_reuse_fence(pool: PgPool) {
    let (device, token, recipient) = setup(&pool).await;
    let s = scope(device, &token, recipient);
    let old_operation = Uuid::new_v4();
    sqlx::query("INSERT INTO presence_replacement_scopes (sender_device,recipient,direct_id,generation,active_group) VALUES ($1,$2,$3,7,$4)")
        .bind(device).bind(recipient).bind(s.direct).bind(b"legacy".as_slice()).execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO presence_replacement_history (sender_device,recipient,direct_id,operation,expected,generation,group_id) VALUES ($1,$2,$3,$4,6,7,$5)")
        .bind(device).bind(recipient).bind(s.direct).bind(old_operation).bind(b"legacy".as_slice()).execute(&pool).await.unwrap();
    assert!(!validate(&pool, &s, 7, b"legacy").await.unwrap());
    assert!(matches!(
        replace(&pool, &s, 6, 7, b"legacy", old_operation).await,
        Err(Error::Conflict)
    ));
    assert!(matches!(
        replace(&pool, &s, 7, 8, b"legacy", Uuid::new_v4()).await,
        Err(Error::Conflict)
    ));
    // A new operation must not reuse an earlier operation ID either.
    assert!(matches!(
        replace(&pool, &s, 7, 8, b"fresh", old_operation).await,
        Err(Error::Conflict)
    ));
    let operation = Uuid::new_v4();
    replace(&pool, &s, 7, 8, b"fresh", operation).await.unwrap();
    replace(&pool, &s, 7, 8, b"fresh", operation).await.unwrap();
    assert!(validate(&pool, &s, 8, b"fresh").await.unwrap());
    let rows: Vec<(i64, Option<i64>)> = sqlx::query_as("SELECT generation,consent_generation FROM presence_replacement_history WHERE sender_device=$1 ORDER BY generation")
        .bind(device).fetch_all(&pool).await.unwrap();
    assert_eq!(rows, vec![(7, None), (8, Some(1))]);
    assert!(matches!(
        replace(&pool, &s, 8, 9, b"legacy", Uuid::new_v4()).await,
        Err(Error::Conflict)
    ));
}

#[sqlx::test(migrations = "./migrations")]
async fn retry_requires_both_scope_and_history_consent_stamps(pool: PgPool) {
    let (device, token, recipient) = setup(&pool).await;
    let s = scope(device, &token, recipient);
    let operation = Uuid::new_v4();
    replace(&pool, &s, 0, 1, b"A", operation).await.unwrap();
    for (active, history) in [
        (None::<i64>, Some(1_i64)),
        (Some(2), Some(1)),
        (Some(1), None),
        (Some(1), Some(2)),
    ] {
        sqlx::query(
            "UPDATE presence_replacement_scopes SET consent_generation=$2 WHERE sender_device=$1",
        )
        .bind(device)
        .bind(active)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE presence_replacement_history SET consent_generation=$2 WHERE sender_device=$1",
        )
        .bind(device)
        .bind(history)
        .execute(&pool)
        .await
        .unwrap();
        assert!(matches!(
            replace(&pool, &s, 0, 1, b"A", operation).await,
            Err(Error::Conflict)
        ));
        assert_eq!(
            validate(&pool, &s, 1, b"A").await.unwrap(),
            active == Some(1)
        );
    }
}

#[sqlx::test(migrations = "./migrations")]
async fn consent_stamps_preserve_safe_integer_upper_bound(pool: PgPool) {
    let (device, token, recipient) = setup(&pool).await;
    let mut s = scope(device, &token, recipient);
    s.grant_generation = MAX_GENERATION;
    sqlx::query("UPDATE presence_versions SET version=$2 WHERE account_id=(SELECT account_id FROM devices WHERE device_id=$1)")
        .bind(device).bind(MAX_GENERATION).execute(&pool).await.unwrap();
    sqlx::query("UPDATE presence_grants SET generation=$3 WHERE sender=(SELECT account_id FROM devices WHERE device_id=$1) AND recipient=$2")
        .bind(device).bind(recipient).bind(MAX_GENERATION).execute(&pool).await.unwrap();
    let operation = Uuid::new_v4();
    replace(&pool, &s, 0, 1, b"A", operation).await.unwrap();
    replace(&pool, &s, 0, 1, b"A", operation).await.unwrap();
    assert!(validate(&pool, &s, 1, b"A").await.unwrap());
    let stamps: (Option<i64>, Option<i64>) = sqlx::query_as("SELECT s.consent_generation,h.consent_generation FROM presence_replacement_scopes s JOIN presence_replacement_history h USING(sender_device,recipient,direct_id) WHERE sender_device=$1")
        .bind(device).fetch_one(&pool).await.unwrap();
    assert_eq!(stamps, (Some(MAX_GENERATION), Some(MAX_GENERATION)));
}
