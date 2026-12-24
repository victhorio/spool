use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use spool_server::{ShareOrigin, admin};
use sqlx::PgPool;
use uuid::Uuid;

pub(super) const ORIGIN: &str = "https://share.spool.example.com";
const HOST: &str = "share.spool.example.com";

#[test]
fn share_origin_configuration() {
    ShareOrigin::new(ORIGIN).unwrap();
    ShareOrigin::new("http://localhost:5174").unwrap();
    ShareOrigin::new("http://[::1]:5174").unwrap();
    for invalid in [
        "http://share.spool.example.com",
        "https://share.spool.example.com/a",
        "https://share.spool.example.com/?token=123",
        "https://share.spool.example.com/#fragment",
        "https://user:password@share.spool.example.com",
    ] {
        assert!(ShareOrigin::new(invalid).is_err(), "{invalid}");
    }
}

pub(super) async fn contract(owner: &Client, url: &str, pool: &PgPool) {
    let guest = Client::new();
    let source = admin::add_source(pool, "sharing fixture").await.unwrap();
    let body = "<!doctype html><title>Report</title><h1>Synthetic report</h1>";
    let created = guest
        .post(format!("{url}/v1/artifacts?title=Report"))
        .header("content-type", "text/html")
        .bearer_auth(&source.token)
        .body(body)
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);
    let artifact = created.json::<Value>().await.unwrap()["artifact"].clone();
    assert_eq!(artifact["has_public_link"], false);
    let id = artifact["id"].as_str().unwrap();
    let endpoint = format!("{url}/api/artifacts/{id}/share");
    let detail = format!("{url}/api/artifacts/{id}");
    let state = owner.get(&endpoint).send().await.unwrap();
    assert_eq!(state.headers()["cache-control"], "no-store");
    assert_eq!(state.json::<Value>().await.unwrap(), json!({"share":null}));

    for method in [
        reqwest::Method::GET,
        reqwest::Method::PUT,
        reqwest::Method::DELETE,
    ] {
        let denied = guest
            .request(method, &endpoint)
            .bearer_auth(&source.token)
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    }
    let cross_site = owner
        .put(&endpoint)
        .header("origin", ORIGIN)
        .header("sec-fetch-site", "same-site")
        .send()
        .await
        .unwrap();
    super::error(cross_site, StatusCode::FORBIDDEN, "forbidden_origin").await;

    let create = || async {
        let response = owner.put(&endpoint).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        response.json::<Value>().await.unwrap()["share"].clone()
    };
    let (link, retry) = tokio::join!(create(), create());
    assert_eq!(link, retry);
    let token = link["token"].as_str().unwrap();
    assert_eq!(token.parse::<Uuid>().unwrap().get_version_num(), 4);
    assert_eq!(link["url"], format!("{ORIGIN}/a/{token}"));
    let shown = owner
        .get(detail)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let mut expected = json!({"artifact":artifact,"sharing":true});
    expected["artifact"]["has_public_link"] = json!(true);
    expected["artifact"]["favorite"] = json!(false);
    assert_eq!(shown, expected);

    let path = format!("{url}/a/{token}");
    let serve_public = |path: String| guest.get(path).header("host", HOST);
    let raw = serve_public(path.clone()).send().await.unwrap();
    assert_eq!(raw.status(), StatusCode::OK);
    assert_eq!(raw.headers()["content-type"], "text/html; charset=utf-8");
    assert_eq!(raw.headers()["cache-control"], "no-store");
    assert_eq!(raw.headers()["referrer-policy"], "no-referrer");
    assert_eq!(raw.headers()["x-content-type-options"], "nosniff");
    assert!(
        raw.headers()["x-robots-tag"]
            .to_str()
            .unwrap()
            .contains("noindex")
    );
    let csp = raw.headers()["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("sandbox allow-scripts") && !csp.contains("allow-same-origin"));
    assert_eq!(raw.text().await.unwrap(), body);
    let wrong_host = guest
        .get(&path)
        .header("x-forwarded-host", HOST)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_host.status(), StatusCode::FORBIDDEN);
    for path in [
        "/".to_owned(),
        "/api/sessions".to_owned(),
        format!("/api/artifacts/{id}/share"),
        format!("/artifacts/{id}/content"),
        "/v1/artifacts".to_owned(),
        format!("/a/{id}"),
    ] {
        let response = owner
            .get(format!("{url}{path}"))
            .header("host", HOST)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND, "{path}");
    }
    let alternate_authority = owner
        .get(&endpoint)
        .header("host", "SHARE.SPOOL.EXAMPLE.COM.:8443")
        .send()
        .await
        .unwrap();
    assert_eq!(alternate_authority.status(), StatusCode::NOT_FOUND);

    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#;
    let image = guest
        .post(format!("{url}/v1/artifacts?title=Fixture%20image"))
        .header("content-type", "image/svg+xml")
        .bearer_auth(&source.token)
        .body(svg)
        .send()
        .await
        .unwrap();
    assert_eq!(image.status(), StatusCode::CREATED);
    let image = image.json::<Value>().await.unwrap();
    let image_id = image["artifact"]["id"].as_str().unwrap();
    let with_image = format!(r#"<!doctype html><img src="/artifacts/{image_id}/content">"#);
    let edited = "<!doctype html><h1>Updated report</h1>";
    let replace = |id: &str, revision: i64, media_type: &str, content: &str| {
        guest
            .put(format!("{url}/v1/artifacts/{id}?revision={revision}"))
            .header("content-type", media_type)
            .bearer_auth(&source.token)
            .body(content.to_owned())
            .send()
    };
    assert_eq!(
        replace(id, 1, "text/html", &with_image)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let rendered = serve_public(path.clone())
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let (prefix, image_url) = rendered.split_once("src=\"").unwrap();
    assert_eq!(prefix, "<!doctype html><img ");
    let image_path = format!(
        "{url}{}",
        image_url
            .strip_prefix(ORIGIN)
            .unwrap()
            .split('"')
            .next()
            .unwrap()
    );
    let rendered_image = serve_public(image_path.clone()).send().await.unwrap();
    assert_eq!(rendered_image.status(), StatusCode::OK);
    assert_eq!(rendered_image.text().await.unwrap(), svg);
    // An artifact that changes type does not gain a public document URL as an image.
    assert_eq!(
        replace(image_id, 1, "text/html", body)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        serve_public(image_path.clone())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        replace(image_id, 2, "image/svg+xml", svg)
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        replace(id, 2, "text/html", edited).await.unwrap().status(),
        StatusCode::OK
    );
    assert_eq!(
        serve_public(image_path).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        serve_public(path.clone())
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        edited
    );
    let revoke = |token: &str| owner.delete(&endpoint).json(&json!({"token":token}));
    for _ in 0..2 {
        assert_eq!(
            revoke(token)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap(),
            json!({"share":null})
        );
    }
    let gone = serve_public(path).send().await.unwrap();
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);
    assert_eq!(gone.headers()["cache-control"], "no-store");

    let next = create().await;
    assert_ne!(next["token"], token);
    super::error(
        revoke(token).send().await.unwrap(),
        StatusCode::CONFLICT,
        "share_changed",
    )
    .await;
    let next_path = format!("{url}/a/{}", next["token"].as_str().unwrap());
    assert_eq!(
        serve_public(next_path.clone())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    admin::purge_artifact(pool, id).await.unwrap();
    assert_eq!(
        serve_public(next_path).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
}
