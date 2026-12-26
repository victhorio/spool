use super::{A, B, Client, PgPool, StatusCode, error, get, insert_session, json, privacy};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[path = "../support/detail.rs"]
mod fixture;

pub(super) async fn contract(client: &Client, url: &str, pool: &PgPool) {
    for source in [A, B] {
        insert_session(pool, source, "discussion", r#"{"id":"discussion"}"#).await;
    }
    let reply = format!(
        r#"{{ "id" : "reply", "secret": "{}\u0000東京", "exactNumber": 1e3 }}"#,
        "a".repeat(80_000)
    );
    sqlx::query(
        "INSERT INTO messages
             (source_id, session_id, position, message_id, detail, payload_hash,
              retrieval_role, conversation_text, tool_text,
              conversation_spans, tool_spans, outline)
         VALUES
             ($1, 'discussion', 2, 'reply', $2, $3, 'assistant', 'Café 東京',
              'tools only', '[[15,27]]', '[[28,38]]',
              '{\"parts\":[{\"kind\":\"text\"},{\"kind\":\"tool\",\"name\":\"read\",\"failed\":true}]}')",
    )
    .bind(A)
    .bind(fixture::frame(&reply, "retrieval only Café 東京 tools only"))
    .bind(&Sha256::digest(reply.as_bytes())[..])
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO messages
             (source_id, session_id, position, message_id, payload, payload_hash,
              retrieval_role, conversation_text, retrieval_text, tool_text,
              conversation_spans, tool_spans)
         SELECT source, 'discussion', position, id, body::json, sha256(convert_to(body,'UTF8')),
                role, speech, speech, tools, speech_spans::jsonb, tool_spans::jsonb
         FROM (VALUES
             ($1::uuid, 0, 'old', '{\"id\":\"old\",\"text\":\"unprojected\"}',
               null, null, null, null, null),
             ($1::uuid, 1, 'before-outline', '{\"id\":\"before-outline\",\"secret\":\"old detail\"}',
               'user', 'Saved prompt', '', '[[0,12]]', '[]'),
             ($2::uuid, 2, 'other-reply', '{\"id\":\"other-reply\",\"secret\":\"other source\"}',
               'assistant', 'Other reply', '', '[[0,11]]', '[]')
         ) v(source, position, id, body, role, speech, tools, speech_spans, tool_spans)",
    )
    .bind(A)
    .bind(B)
    .execute(pool)
    .await
    .unwrap();
    for source in [A, B] {
        insert_session(
            pool,
            source,
            "branch",
            r#"{"id":"branch","parentID":"discussion","title":"Archived child","opaque":"a\u0000b"}"#,
        )
        .await;
    }
    sqlx::query("UPDATE sessions SET parent_id = 'discussion' WHERE session_id = 'branch'")
        .execute(pool)
        .await
        .unwrap();
    insert_session(pool, B, "foreign-child", r#"{"id":"foreign-child"}"#).await;
    sqlx::query("UPDATE sessions SET parent_id = 'discussion' WHERE session_id = 'foreign-child'")
        .execute(pool)
        .await
        .unwrap();

    let path = format!("{url}/api/sessions/{A}/discussion");
    let raw_response = client.get(&path).send().await.unwrap();
    privacy(&raw_response);
    assert_eq!(raw_response.status(), StatusCode::OK);
    let raw_page = raw_response.text().await.unwrap();
    assert!(
        raw_page.contains(&reply),
        "raw pages preserve exact packed JSON"
    );
    let projected_response = client
        .get(format!("{path}?view=conversation"))
        .send()
        .await
        .unwrap();
    privacy(&projected_response);
    let projected_page = projected_response.text().await.unwrap();
    assert!(projected_page.len() < raw_page.len() / 30);
    for forbidden in ["secret", "retrieval only", "tools only", "foreign-child"] {
        assert!(!projected_page.contains(forbidden), "{projected_page}");
    }
    let response: Value = serde_json::from_str(&projected_page).unwrap();
    assert_eq!(
        response["messages"],
        json!([
            {"index":1,"id":"old","raw":{"id":"old","text":"unprojected"}},
            {"index":2,"id":"before-outline","role":"user","prose":["Saved prompt"],"outline":null},
            {"index":3,"id":"reply","role":"assistant","prose":["Café 東京"],"outline":{"parts":[
                {"kind":"text"},{"kind":"tool","name":"read","failed":true}
            ]}}
        ])
    );
    assert_eq!(
        response["children"],
        json!({"sessions":[{"session":format!("{A}/branch"),"title":"Archived child"}],"more":false})
    );
    let child = get(
        client,
        &format!("{url}/api/sessions/{A}/branch?view=conversation"),
    )
    .await;
    assert_eq!(child["parent_session"], format!("{A}/discussion"));
    let latest = get(client, &format!("{path}?view=conversation&limit=1")).await;
    assert_eq!(latest["first_index"], 3);
    let cursor = latest["earlier_cursor"].as_str().unwrap();
    let earlier = get(
        client,
        &format!("{path}?view=conversation&limit=2&cursor={cursor}"),
    )
    .await;
    assert_eq!(earlier["first_index"], 1);
    assert_eq!(
        earlier["messages"],
        json!(&response["messages"].as_array().unwrap()[..2])
    );
    assert_eq!(earlier["earlier_cursor"], Value::Null);
    assert!(earlier.get("children").is_none());
    sqlx::query(
        "INSERT INTO sessions
             (source_id, session_id, parent_id, revision, format, info, info_sha256,
              upstream_version, collector_version, captured_at)
         SELECT $1, 'branch-' || n, 'discussion', 1, 'opencode.v2',
                json_build_object('id', 'branch-' || n), decode(repeat('ab',32),'hex'), 'test', 'test', now()
         FROM generate_series(1, 9) AS n",
    )
    .bind(A)
    .execute(pool)
    .await
    .unwrap();
    let children = get(client, &format!("{path}?view=conversation")).await;
    assert_eq!(
        children["children"]["sessions"].as_array().unwrap().len(),
        8
    );
    assert_eq!(children["children"]["more"], true);

    let detail = |source, revision, index| {
        format!(
            "{url}/api/message-detail?source={source}&session=discussion&revision={revision}&index={index}"
        )
    };
    let original = client.get(detail(A, 1, 3)).send().await.unwrap();
    privacy(&original);
    assert_eq!(original.status(), StatusCode::OK);
    assert_eq!(original.headers()["content-type"], "application/json");
    assert_eq!(original.text().await.unwrap(), reply);
    let raw_page: Value = serde_json::from_str(&raw_page).unwrap();
    assert_eq!(
        raw_page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["old", "before-outline", "reply"]
    );
    assert_eq!(
        get(client, &detail(B, 1, 3)).await["secret"],
        "other source"
    );
    error(
        client.get(detail(A, 1, 4)).send().await.unwrap(),
        StatusCode::NOT_FOUND,
        "not_found",
    )
    .await;
    error(
        client.get(detail(A, 1, 0)).send().await.unwrap(),
        StatusCode::BAD_REQUEST,
        "malformed_request",
    )
    .await;
    sqlx::query(
        "UPDATE sessions SET revision = 2 WHERE source_id = $1 AND session_id = 'discussion'",
    )
    .bind(A)
    .execute(pool)
    .await
    .unwrap();
    for path in [
        detail(A, 1, 3),
        format!("{path}?view=conversation&cursor={cursor}"),
    ] {
        let stale = client.get(path).send().await.unwrap();
        privacy(&stale);
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        assert_eq!(
            stale.json::<Value>().await.unwrap(),
            json!({"error":{"code":"revision_conflict","current_revision":"2"}})
        );
    }

    // A corrupt frame in the lookahead row must not affect the current page.
    let mut damaged: Vec<u8> = sqlx::query_scalar(
        "SELECT detail FROM messages WHERE source_id = $1 AND session_id = 'discussion' AND position = 2",
    )
    .bind(A)
    .fetch_one(pool)
    .await
    .unwrap();
    *damaged.last_mut().unwrap() ^= 1;
    sqlx::query(
        "UPDATE messages SET detail = $2, payload = NULL, retrieval_text = NULL
         WHERE source_id = $1 AND session_id = 'discussion' AND position = 1",
    )
    .bind(A)
    .bind(damaged)
    .execute(pool)
    .await
    .unwrap();
    let unaffected = get(client, &format!("{path}?view=conversation")).await;
    assert_eq!(unaffected["messages"], response["messages"]);
    let latest = get(client, &format!("{path}?limit=1")).await;
    assert_eq!(latest["first_index"], 3);
    assert_eq!(latest["messages"], json!([raw_page["messages"][2]]));
    let cursor = latest["earlier_cursor"].as_str().unwrap();
    for endpoint in [detail(A, 2, 2), format!("{path}?cursor={cursor}")] {
        error(
            client.get(endpoint).send().await.unwrap(),
            StatusCode::SERVICE_UNAVAILABLE,
            "invalid_archive",
        )
        .await;
    }
}

pub(super) async fn message_budgets(client: &Client, url: &str, pool: &PgPool) {
    const LARGE: i32 = 9 * 1024 * 1024;
    for session in ["budget-raw", "budget-projected"] {
        insert_session(pool, A, session, &json!({"id":session}).to_string()).await;
        sqlx::query(
            "INSERT INTO messages \
                (source_id, session_id, position, message_id, payload, payload_hash, \
                 retrieval_role, conversation_text, retrieval_text, tool_text, \
                 conversation_spans, tool_spans) \
              SELECT $1, $2, position, id, body, sha256(convert_to(body::text,'UTF8')), \
                CASE WHEN $3 THEN 'assistant' END, CASE WHEN $3 THEN text END, \
                CASE WHEN $3 THEN text END, CASE WHEN $3 THEN '' END, \
                CASE WHEN $3 THEN jsonb_build_array(jsonb_build_array(0, octet_length(text))) END, \
                CASE WHEN $3 THEN '[]'::jsonb END \
             FROM (SELECT n AS position, 'm' || n AS id, \
                    repeat('x', CASE WHEN n = 2 THEN $4 ELSE 10 END) AS text \
                   FROM generate_series(0, 4) n) fixture \
              CROSS JOIN LATERAL (SELECT CASE WHEN $3 THEN json_build_object('id', id) \
                 ELSE json_build_object('id', id, 'text', text) END AS body) data",
        )
        .bind(A)
        .bind(session)
        .bind(session == "budget-projected")
        .bind(LARGE)
        .execute(pool)
        .await
        .unwrap();
    }
    insert_session(pool, A, "budget-packed", r#"{"id":"budget-packed"}"#).await;
    let (frames, hashes): (Vec<_>, Vec<_>) = (0..5)
        .map(|position| {
            let size = if position == 2 { LARGE as usize } else { 10 };
            let payload = json!({"id":format!("m{position}"),"text":"x".repeat(size)}).to_string();
            (
                fixture::frame(&payload, ""),
                Sha256::digest(payload.as_bytes()).to_vec(),
            )
        })
        .unzip();
    assert!(frames[2].len() < 8 * 1024);
    sqlx::query(
        "INSERT INTO messages \
            (source_id, session_id, position, message_id, detail, payload_hash, \
             retrieval_role, conversation_text, tool_text, conversation_spans, tool_spans) \
          SELECT $1, 'budget-packed', n - 1, 'm' || (n - 1), frame, \
            hash, 'assistant', '', '', '[]', '[]' \
          FROM unnest($2::bytea[], $3::bytea[]) WITH ORDINALITY AS t(frame, hash, n)",
    )
    .bind(A)
    .bind(frames)
    .bind(hashes)
    .execute(pool)
    .await
    .unwrap();
    for (session, view) in [
        ("budget-raw", ""),
        ("budget-raw", "&view=conversation"),
        ("budget-projected", "&view=conversation"),
        ("budget-packed", ""),
    ] {
        let path = format!("{url}/api/sessions/{A}/{session}?limit=200{view}");
        let recent = get(client, &path).await;
        assert_page(&recent, 4, &["m3", "m4"]);
        let cursor = recent["earlier_cursor"].as_str().unwrap();
        let large = get(client, &format!("{path}&cursor={cursor}")).await;
        assert_page(&large, 3, &["m2"]);
        let message = &large["messages"][0];
        let text = match (session, view) {
            ("budget-projected", _) => &message["prose"][0],
            (_, "") => &message["text"],
            _ => &message["raw"]["text"],
        };
        assert_eq!(text.as_str().unwrap().len(), LARGE as usize);
        let cursor = large["earlier_cursor"].as_str().unwrap();
        let old = get(client, &format!("{path}&cursor={cursor}")).await;
        assert_page(&old, 1, &["m0", "m1"]);
        assert_eq!(old["earlier_cursor"], Value::Null);
    }
}

fn assert_page(page: &Value, first: i32, ids: &[&str]) {
    assert_eq!(page["first_index"], first);
    let actual: Vec<_> = page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["id"].as_str().unwrap())
        .collect();
    assert_eq!(actual, ids);
}
