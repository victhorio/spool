use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

use super::*;
use crate::{
    admin,
    artifacts::{content, library},
    auth::Source,
    connect, migrate,
};

const IMAGE_HTML: &str = "art_aaaaaaaaaaaa";
const IMAGE_MARKDOWN: &str = "art_bbbbbbbbbbbb";
const IMAGE_UNUSED: &str = "art_cccccccccccc";
const IMAGE_CSS: &str = "art_dddddddddddd";
const HTML: &str = "art_eeeeeeeeeeee";
const MARKDOWN: &str = "art_ffffffffffff";
const GRACE: &str = "art_gggggggggggg";
const UNOPENED_DUE: &str = "art_hhhhhhhhhhhh";
const UNOPENED_FRESH: &str = "art_iiiiiiiiiiii";
const OPENED_DUE: &str = "art_jjjjjjjjjjjj";
const OPENED_FRESH: &str = "art_kkkkkkkkkkkk";
const FAVORITE: &str = "art_mmmmmmmmmmmm";
const SHARED: &str = "art_nnnnnnnnnnnn";
const IMAGE_ENTITY: &str = "art_pppppppppppp";

async fn seed(pool: &PgPool, source: Uuid, id: &str, media: &str, body: &str, hours_ago: i32) {
    sqlx::query(
        "INSERT INTO artifacts \
         (id, source_id, session_id, title, media_type, revision, size, text_content, binary_content, created_at) \
         VALUES ($1, $2, 'ses_origin', $1, $3, 1, $4, \
                 CASE WHEN $3 != 'image/png' THEN $5 END, \
                 CASE WHEN $3 = 'image/png' THEN decode('89504e470d0a1a0a', 'hex') END, \
                 now() - $6 * interval '1 hour')",
    )
    .bind(id)
    .bind(source)
    .bind(media)
    .bind(body.len() as i32)
    .bind(body)
    .bind(hours_ago)
    .execute(pool)
    .await
    .unwrap();
}

async fn send(app: &Router, method: &str, path: &str, body: &str) -> (StatusCode, Value) {
    let request = Request::builder()
        .uri(path)
        .method(method)
        .header("content-type", "application/json")
        .body(Body::from(body.to_owned()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
    let json = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body).unwrap()
    };
    (status, json)
}

async fn plain(pool: &PgPool, source: Uuid, id: &str, age_hours: i32) {
    seed(pool, source, id, "text/plain", "receipt", age_hours).await;
}

#[tokio::test]
async fn artifact_retention_contract() {
    let Ok(url) = std::env::var("SPOOL_TEST_DATABASE_URL") else {
        eprintln!("Artifact retention regression skipped: set SPOOL_TEST_DATABASE_URL");
        return;
    };
    let admin_pool = connect(&url).await.unwrap();
    let database = format!("spool_artifact_test_{}", Uuid::new_v4().simple());
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {database}")))
        .execute(&admin_pool)
        .await
        .unwrap();
    let mut url = reqwest::Url::parse(&url).unwrap();
    url.set_path(&database);
    let test = tokio::spawn(async move {
        let pool = connect(url.as_str()).await.unwrap();
        exercise(&pool).await;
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

async fn exercise(pool: &PgPool) {
    sqlx::migrate!().run_to(9, pool).await.unwrap();
    let source = admin::add_source(pool, "Artifact laptop")
        .await
        .unwrap()
        .source_id;
    let markdown = format!(
        "![chart][asset]\n\n[asset]: https://reader.example.test/artifacts/{IMAGE_MARKDOWN}"
    );
    let html = format!(
        "<picture><source srcset='/artifacts/{IMAGE_HTML}/content 2x'><img src='other.png'></picture>\
         <img src='/artifacts/art&#95ppp&#9;ppp&#13;ppp&#10;ppp/content'>\
         <style>body {{ background: url('/artifacts/{IMAGE_CSS}/content') }}</style>"
    );
    for image in [
        IMAGE_HTML,
        IMAGE_MARKDOWN,
        IMAGE_UNUSED,
        IMAGE_CSS,
        IMAGE_ENTITY,
    ] {
        seed(pool, source, image, "image/png", "12345678", 3000).await;
    }
    seed(pool, source, HTML, "text/html", &html, 3000).await;
    seed(pool, source, MARKDOWN, "text/markdown", &markdown, 3000).await;
    plain(pool, source, GRACE, 3000).await;
    migrate(pool).await.unwrap();
    let (grace, opened): (bool, bool) = sqlx::query_as(
        "SELECT grace_until BETWEEN now() + interval '1439 hours' AND now() + interval '1440 hours', \
         last_opened_at IS NOT NULL FROM artifact_owner WHERE artifact_id = $1",
    )
    .bind(GRACE)
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(
        grace && !opened,
        "migration grants a grace period without a visit"
    );
    sqlx::query(
        "UPDATE artifact_owner SET grace_until = now() - interval '1 hour' \
         WHERE artifact_id = ANY($1)",
    )
    .bind([
        IMAGE_HTML,
        IMAGE_MARKDOWN,
        IMAGE_UNUSED,
        IMAGE_CSS,
        IMAGE_ENTITY,
        HTML,
    ])
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("UPDATE artifact_owner SET favorite = true WHERE artifact_id = $1")
        .bind(HTML)
        .execute(pool)
        .await
        .unwrap();
    assert!(preview(pool).await.unwrap().references_pending);
    assert_eq!(
        sweep(pool).await.unwrap(),
        0,
        "never sweep a partial reference index"
    );
    assert!(backfill_one(pool).await.unwrap());
    assert!(backfill_one(pool).await.unwrap());
    assert!(!backfill_one(pool).await.unwrap());
    assert!(!preview(pool).await.unwrap().references_pending);

    plain(pool, source, UNOPENED_DUE, 48).await;
    plain(pool, source, UNOPENED_FRESH, 47).await;
    plain(pool, source, OPENED_DUE, 3000).await;
    plain(pool, source, OPENED_FRESH, 3000).await;
    plain(pool, source, FAVORITE, 3000).await;
    plain(pool, source, SHARED, 3000).await;
    sqlx::query(
        "INSERT INTO artifact_owner (artifact_id, last_opened_at) \
         VALUES ($1, now() - interval '1440 hours'), ($2, now() - interval '1439 hours')",
    )
    .bind(OPENED_DUE)
    .bind(OPENED_FRESH)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("UPDATE artifacts SET share_token = $2 WHERE id = $1")
        .bind(SHARED)
        .bind(Uuid::new_v4())
        .execute(pool)
        .await
        .unwrap();
    let app = Router::new()
        .merge(library::reader_routes(true).with_state(pool.clone()))
        .merge(content::reader_routes().with_state(pool.clone()))
        .merge(library::owner_routes(pool.clone()))
        .merge(library::machine_routes().with_state(pool.clone()))
        .merge(
            content::machine_routes(pool.clone(), pool.clone()).layer(Extension(Source(source))),
        );
    let (_, before) = send(&app, "GET", &format!("/api/artifacts/{FAVORITE}"), "").await;
    assert_eq!(
        send(
            &app,
            "PUT",
            &format!("/api/artifacts/{FAVORITE}/favorite"),
            r#"{"favorite":true}"#
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let (_, after) = send(&app, "GET", &format!("/api/artifacts/{FAVORITE}"), "").await;
    assert_eq!(
        after["artifact"]["revision"],
        before["artifact"]["revision"]
    );
    assert_eq!(
        after["artifact"]["updated_at"],
        before["artifact"]["updated_at"]
    );
    assert_eq!(after["artifact"]["favorite"], true);

    let report = preview(pool).await.unwrap();
    assert_eq!(
        report
            .eligible
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        [IMAGE_UNUSED, OPENED_DUE, UNOPENED_DUE]
    );
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM expired_artifacts")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(count, 0, "dry run does not alter the library");
    let mut editing = begin_write(pool).await.unwrap();
    sqlx::query("UPDATE artifacts SET text_content = text_content WHERE id = $1")
        .bind(HTML)
        .execute(&mut *editing)
        .await
        .unwrap();
    assert_eq!(
        sweep(pool).await.unwrap(),
        0,
        "maintenance waits for an in-flight content edit"
    );
    editing.rollback().await.unwrap();
    let mut sharing = pool.begin().await.unwrap();
    sqlx::query("UPDATE artifacts SET share_token = $2 WHERE id = $1")
        .bind(UNOPENED_DUE)
        .bind(Uuid::new_v4())
        .execute(&mut *sharing)
        .await
        .unwrap();
    assert_eq!(
        sweep(pool).await.unwrap(),
        2,
        "skip an artifact being shared while expiring other artifacts"
    );
    sharing.rollback().await.unwrap();
    assert_eq!(sweep(pool).await.unwrap(), 1);
    let image = Request::builder()
        .uri(format!("/artifacts/{IMAGE_ENTITY}/content"))
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(image).await.unwrap();
    assert_eq!(
        response.status(),
        StatusCode::OK,
        "a favorited report still embeds this image"
    );
    let (_, recent) = send(&app, "GET", "/api/artifacts", "").await;
    assert!(
        recent["artifacts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|artifact| artifact["id"] != IMAGE_ENTITY),
        "the encoded URL also identifies the image as an embed"
    );
    let (status, expired) = send(&app, "GET", &format!("/v1/artifacts/{UNOPENED_DUE}"), "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(expired["text"], Value::Null);
    assert_eq!(expired["artifact"]["title"], UNOPENED_DUE);
    assert_eq!(expired["artifact"]["session"], "ses_origin");
    assert_eq!(expired["artifact"]["source_id"], source.to_string());
    assert_eq!(expired["artifact"]["source_label"], "Artifact laptop");
    assert_eq!(expired["artifact"]["type"], "text/plain");
    assert_eq!(expired["artifact"]["size"], 7);
    assert!(expired["artifact"]["expired_at"].is_string());
    let (_, detail) = send(&app, "GET", &format!("/api/artifacts/{UNOPENED_DUE}"), "").await;
    assert_eq!(detail["artifact"], expired["artifact"]);
    assert_eq!(detail["sharing"], false);
    let (_, found) = send(
        &app,
        "GET",
        &format!("/v1/artifacts?query={UNOPENED_DUE}"),
        "",
    )
    .await;
    assert_eq!(found["artifacts"], json!([]));
    for (method, path, body) in [
        ("GET", format!("/artifacts/{UNOPENED_DUE}/content"), ""),
        ("POST", format!("/api/artifacts/{UNOPENED_DUE}/open"), ""),
        (
            "PATCH",
            format!("/v1/artifacts/{UNOPENED_DUE}"),
            r#"{"revision":"1","title":"new"}"#,
        ),
        ("GET", "/v1/artifacts/art_zzzzzzzzzzzz".into(), ""),
    ] {
        assert_eq!(
            send(&app, method, &path, body).await.0,
            StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    let owner_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM artifact_owner WHERE artifact_id = $1")
            .bind(UNOPENED_DUE)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(owner_count, 0);
    assert_eq!(
        send(
            &app,
            "POST",
            &format!("/api/artifacts/{OPENED_FRESH}/open"),
            ""
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let opened_now: bool = sqlx::query_scalar("SELECT last_opened_at > now() - interval '1 minute' FROM artifact_owner WHERE artifact_id = $1")
        .bind(OPENED_FRESH).fetch_one(pool).await.unwrap();
    assert!(opened_now);

    // A failed patch leaves reference records alone. A successful patch or
    // replacement removes old references in the content transaction.
    let bad = json!({"revision":"1","edits":[{"old":markdown,"new":""},{"old":"absent","new":""}]})
        .to_string();
    assert_eq!(
        send(&app, "PATCH", &format!("/v1/artifacts/{MARKDOWN}"), &bad)
            .await
            .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(sweep(pool).await.unwrap(), 0);
    let good = json!({"revision":"1","edits":[{"old":markdown,"new":""}]}).to_string();
    assert_eq!(
        send(&app, "PATCH", &format!("/v1/artifacts/{MARKDOWN}"), &good)
            .await
            .0,
        StatusCode::OK
    );
    let replace = Request::builder()
        .method("PUT")
        .uri(format!("/v1/artifacts/{HTML}?revision=1"))
        .header("content-type", "text/plain")
        .body(Body::from("replaced"))
        .unwrap();
    let response = app.clone().oneshot(replace).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!preview(pool).await.unwrap().references_pending);
    maintenance_pass(pool).await.unwrap();
    assert_eq!(preview(pool).await.unwrap().eligible.len(), 0);
    for image in [IMAGE_HTML, IMAGE_MARKDOWN, IMAGE_CSS, IMAGE_ENTITY] {
        assert!(
            send(&app, "GET", &format!("/v1/artifacts/{image}"), "")
                .await
                .1["artifact"]["expired_at"]
                .is_string(),
            "{image} should expire after its document removed the reference"
        );
    }
    admin::purge_artifact(pool, UNOPENED_DUE).await.unwrap();
    assert_eq!(
        send(&app, "GET", &format!("/v1/artifacts/{UNOPENED_DUE}"), "")
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    admin::purge_session(pool, source, "ses_origin")
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM expired_artifacts")
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(count, 0, "purging a session removes all of its tombstones");
}
