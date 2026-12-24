use axum::response::IntoResponse;
use sqlx::AssertSqlSafe;

use super::*;
use crate::{admin, connect, migrate};

#[tokio::test]
async fn delivery_contract() {
    let Ok(url) = std::env::var("SPOOL_TEST_DATABASE_URL") else {
        eprintln!("Delivery regressions skipped: set SPOOL_TEST_DATABASE_URL");
        return;
    };
    let admin_pool = connect(&url).await.unwrap();
    let database = format!("spool_delivery_test_{}", Uuid::new_v4().simple());
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {database}")))
        .execute(&admin_pool)
        .await
        .unwrap();
    let mut url = reqwest::Url::parse(&url).unwrap();
    url.set_path(&database);
    let test = tokio::spawn(async move {
        let pool = connect(url.as_str()).await.unwrap();
        migrate(&pool).await.unwrap();
        let mailbox = Mailbox::new(pool.clone());
        let a = admin::add_source(&pool, "Synthetic source A")
            .await
            .unwrap()
            .source_id;
        let b = admin::add_source(&pool, "Synthetic source B")
            .await
            .unwrap()
            .source_id;
        for source in [a, b] {
            assert!(
                presence::heartbeat(&pool, source, Protocol::Typed, &[], true, true)
                    .await
                    .is_ok()
            );
        }
        model_requires_capable_poll(&mailbox, a, b).await;
        retries_do_not_starve(&mailbox, a, b).await;
        purge_cancels_and_blocks_enqueue(&mailbox, a, b).await;
        accepted_start_resolution(&mailbox, b, a).await;
        revocation_cancels_pending(&mailbox, a, b).await;
        pool.close().await;
    })
    .await;
    sqlx::query(AssertSqlSafe(format!(
        "DROP DATABASE {database} WITH (FORCE)"
    )))
    .execute(&admin_pool)
    .await
    .unwrap();
    admin_pool.close().await;
    test.unwrap();
}

const TEXT: &str = "Synthetic prompt payload.";
const FINGERPRINT: [u8; 32] = [1; 32];

struct Prompt<'a> {
    id: Uuid,
    source: Uuid,
    command: Command<'a>,
    sender: Sender<'a>,
}

impl<'a> Prompt<'a> {
    fn message(source: Uuid, session: &'a str, sender: Sender<'a>) -> Self {
        Self {
            id: Uuid::new_v4(),
            source,
            command: Command::Message {
                session,
                text: TEXT,
            },
            sender,
        }
    }

    async fn enqueue(self, mailbox: &Mailbox) -> Result<Enqueue, ApiError> {
        mailbox
            .enqueue(
                self.id,
                self.source,
                self.command,
                Some(self.sender),
                Some(&FINGERPRINT),
            )
            .await
    }

    async fn queued(self, mailbox: &Mailbox) -> Uuid {
        let id = self.id;
        assert!(matches!(self.enqueue(mailbox).await, Ok(Enqueue::Queued)));
        id
    }
}

async fn model_requires_capable_poll(mailbox: &Mailbox, sender: Uuid, receiver: Uuid) {
    let model = "provider/nested/model#low";
    let start = || Prompt {
        id: Uuid::new_v4(),
        source: receiver,
        command: Command::Start {
            session: "model-start",
            directory: None,
            model: Some(model),
            text: TEXT,
        },
        sender: (sender, "initiator"),
    };
    let advertise = |supported| {
        presence::heartbeat(
            &mailbox.pool,
            receiver,
            Protocol::Typed,
            &[],
            true,
            supported,
        )
    };
    assert!(advertise(false).await.is_ok());
    assert!(matches!(
        start().enqueue(mailbox).await,
        Ok(Enqueue::Unavailable)
    ));
    assert!(advertise(true).await.is_ok());
    let id = start().queued(mailbox).await;
    let message = Prompt::message(receiver, "other", (sender, "initiator"))
        .queued(mailbox)
        .await;
    let older = mailbox
        .collect(receiver, Protocol::Typed, false)
        .await
        .ok()
        .unwrap();
    assert_eq!(older.len(), 1);
    assert_eq!(older[0].id, message);
    let current = mailbox
        .collect(receiver, Protocol::Typed, true)
        .await
        .ok()
        .unwrap();
    assert_eq!(current.len(), 1);
    assert_eq!(current[0].id, id);
    assert_eq!(current[0].model.as_deref(), Some(model));
    assert!(!current[0].replayed);
    let outcomes = [id, message].map(|id| Acknowledgement {
        id,
        result: Outcome::Accepted,
    });
    assert!(mailbox.acknowledge(receiver, &outcomes).await.is_ok());
}

async fn retries_do_not_starve(mailbox: &Mailbox, sender: Uuid, receiver: Uuid) {
    let prompt = || Prompt::message(receiver, "fairness-fixture", (sender, "fairness-sender"));
    let mut stopped = Vec::new();
    for _ in 0..BATCH {
        stopped.push(prompt().queued(mailbox).await);
    }
    let first = mailbox
        .collect(receiver, Protocol::Typed, true)
        .await
        .ok()
        .unwrap();
    assert_eq!(first.len(), BATCH as usize);
    assert!(first.iter().all(|command| !command.replayed));

    // No acknowledgement for the first five, modeling persistent SDK errors.
    let healthy = prompt().queued(mailbox).await;
    let second = mailbox
        .collect(receiver, Protocol::Typed, true)
        .await
        .ok()
        .unwrap();
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].id, healthy);

    sqlx::query(
        "UPDATE deliveries SET offered_at = now() - interval '6 seconds' WHERE id = ANY($1)",
    )
    .bind(&stopped)
    .execute(&mailbox.pool)
    .await
    .unwrap();
    let another = prompt().queued(mailbox).await;
    let third = mailbox
        .collect(receiver, Protocol::Typed, true)
        .await
        .ok()
        .unwrap();
    assert_eq!(third.len(), BATCH as usize);
    assert_eq!(third[0].id, another);
    assert!(third[1..].iter().all(|command| command.replayed));

    let unoffered = prompt().queued(mailbox).await;
    let old_receipt = prompt().queued(mailbox).await;
    sqlx::query(
        "UPDATE deliveries SET created_at = now() - interval '11 minutes' WHERE id = ANY($1)",
    )
    .bind([another, unoffered])
    .execute(&mailbox.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE deliveries SET created_at = now() - interval '66 minutes' WHERE id = $1")
        .bind(old_receipt)
        .execute(&mailbox.pool)
        .await
        .unwrap();
    let service = tokio::spawn(maintain(mailbox.pool.clone()));
    time::timeout(Duration::from_secs(2), async {
        loop {
            let states: Vec<String> = sqlx::query_scalar("SELECT outcome FROM deliveries WHERE id = ANY($1) AND outcome IS NOT NULL ORDER BY outcome")
                .bind([another, unoffered]).fetch_all(&mailbox.pool).await.unwrap();
            if states == ["expired", "uncertain"] { break; }
            time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    service.abort();
    let pending_payloads: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM deliveries WHERE id = ANY($1) AND text IS NOT NULL",
    )
    .bind([another, unoffered, old_receipt])
    .fetch_one(&mailbox.pool)
    .await
    .unwrap();
    let retained: i64 = sqlx::query_scalar("SELECT count(*) FROM deliveries WHERE id = $1")
        .bind(old_receipt)
        .fetch_one(&mailbox.pool)
        .await
        .unwrap();
    assert_eq!((pending_payloads, retained), (0, 0));
}

async fn purge_cancels_and_blocks_enqueue(mailbox: &Mailbox, a: Uuid, b: Uuid) {
    let purged = "purge-fixture";
    let target = "delivery-fixture";
    let from_purged = Prompt::message(b, target, (a, purged))
        .queued(mailbox)
        .await;
    let to_purged = Prompt::message(a, purged, (b, "other-session"))
        .queued(mailbox)
        .await;
    let offered = Prompt::message(a, purged, (b, "other-session"))
        .queued(mailbox)
        .await;
    let unaffected = Prompt::message(b, target, (b, purged))
        .queued(mailbox)
        .await;
    let pending_start = Prompt {
        id: Uuid::new_v4(),
        source: b,
        command: Command::Start {
            session: "ses_spool_purge_pending",
            directory: Some("/synthetic"),
            model: Some("provider/model"),
            text: TEXT,
        },
        sender: (a, purged),
    }
    .queued(mailbox)
    .await;
    sqlx::query("UPDATE deliveries SET offered_protocol = 2, offered_at = now() WHERE id = $1")
        .bind(offered)
        .execute(&mailbox.pool)
        .await
        .unwrap();
    admin::purge_session(&mailbox.pool, a, purged)
        .await
        .unwrap();
    for (source, id, state) in [
        (a, from_purged, "cancelled"),
        (b, to_purged, "cancelled"),
        (b, offered, "uncertain"),
        (a, pending_start, "cancelled"),
    ] {
        let receipt = mailbox
            .replay(
                Tracked {
                    id,
                    fingerprint: FINGERPRINT,
                },
                source,
            )
            .await
            .ok()
            .flatten()
            .unwrap();
        assert_eq!(receipt.state, state);
        assert_eq!(receipt.failure.as_deref(), Some("session_purged"));
        let scrubbed: bool = sqlx::query_scalar(
            "SELECT text IS NULL AND directory IS NULL FROM deliveries WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&mailbox.pool)
        .await
        .unwrap();
        assert!(scrubbed);
    }
    assert_eq!(
        mailbox.receipt(b, unaffected).await.ok().unwrap().state,
        "queued"
    );
    assert!(matches!(
        Prompt::message(b, target, (a, purged))
            .enqueue(mailbox)
            .await,
        Ok(Enqueue::Purged)
    ));
    assert!(matches!(
        Prompt::message(a, purged, (b, "other-session"))
            .enqueue(mailbox)
            .await,
        Ok(Enqueue::Purged)
    ));

    // A purge can win before it writes or commits its tombstone.
    let racing = "purge-race";
    let mut tx = mailbox.pool.begin().await.unwrap();
    cancel_pending(&mut tx, b, Some(racing)).await.unwrap();
    let mut waiting = Box::pin(Prompt::message(b, racing, (a, "another-sender")).enqueue(mailbox));
    assert!(
        time::timeout(Duration::from_millis(150), &mut waiting)
            .await
            .is_err()
    );
    Prompt::message(b, target, (a, "another-sender"))
        .queued(mailbox)
        .await;
    sqlx::query("INSERT INTO sessions(source_id, session_id, revision, format, deleted_at) VALUES ($1, $2, 1, 'opencode.v2', now())")
        .bind(b).bind(racing).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    assert!(matches!(waiting.await, Ok(Enqueue::Purged)));
}

async fn revocation_cancels_pending(mailbox: &Mailbox, sender: Uuid, receiver: Uuid) {
    let start = || Prompt {
        id: Uuid::new_v4(),
        source: receiver,
        command: Command::Start {
            session: "pending-start",
            directory: Some("/synthetic"),
            model: Some("provider/model#low"),
            text: TEXT,
        },
        sender: (sender, "initiator"),
    };
    let pending = start().queued(mailbox).await;
    let offered = Prompt::message(sender, "target", (receiver, "other"))
        .queued(mailbox)
        .await;
    sqlx::query("UPDATE deliveries SET offered_protocol = 2, offered_at = now() WHERE id = $1")
        .bind(offered)
        .execute(&mailbox.pool)
        .await
        .unwrap();
    admin::revoke_source(&mailbox.pool, sender).await.unwrap();
    let states: Vec<String> = sqlx::query_scalar(
        "SELECT outcome FROM deliveries WHERE id = ANY($1) AND failure = 'source_revoked' \
         AND text IS NULL AND directory IS NULL ORDER BY outcome",
    )
    .bind([pending, offered])
    .fetch_all(&mailbox.pool)
    .await
    .unwrap();
    assert_eq!(states, ["cancelled", "uncertain"]);
    // A request authenticated before revocation must not recreate queued work.
    assert!(matches!(
        start().enqueue(mailbox).await,
        Ok(Enqueue::Unavailable)
    ));
}

async fn accepted_start_resolution(mailbox: &Mailbox, sender: Uuid, receiver: Uuid) {
    let id = "native-id-without-a-spool-prefix";
    let qualified = format!("{receiver}/{id}");
    for source in [sender, receiver] {
        sqlx::query(
            "INSERT INTO deliveries(id, source_id, session_id, sender_source_id, sender_session_id, kind, offered_protocol, outcome) \
             VALUES ($1, $2, $3, $4, 'start-sender', 'start', 2, 'accepted')",
        )
        .bind(Uuid::new_v4()).bind(source).bind(id).bind(sender).execute(&mailbox.pool).await.unwrap();
    }
    assert_eq!(
        mailbox.target(&qualified).await.ok().unwrap().source_id,
        receiver
    );
    assert_eq!(
        mailbox
            .target(id)
            .await
            .err()
            .unwrap()
            .into_response()
            .status(),
        StatusCode::CONFLICT
    );
    sqlx::query(
        "INSERT INTO sessions(source_id, session_id, revision, format, info, info_sha256, upstream_version, collector_version, captured_at) \
         VALUES ($1, $2, 1, 'opencode.v2', '{}'::json, decode(repeat('00',32), 'hex'), 'fixture', 'fixture', now())",
    )
    .bind(receiver).bind(id).execute(&mailbox.pool).await.unwrap();
    assert_eq!(
        mailbox.target(&qualified).await.ok().unwrap().source_id,
        receiver
    );
    assert_eq!(
        mailbox
            .target(id)
            .await
            .err()
            .unwrap()
            .into_response()
            .status(),
        StatusCode::CONFLICT
    );
    admin::purge_session(&mailbox.pool, receiver, id)
        .await
        .unwrap();
    assert_eq!(
        mailbox
            .target(&qualified)
            .await
            .err()
            .unwrap()
            .into_response()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(mailbox.target(id).await.ok().unwrap().source_id, sender);
}
