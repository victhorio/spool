//! Artifact listings, reader metadata, and owner activity.

use axum::{
    Extension, Json, Router,
    extract::{Request, State},
    http::StatusCode,
    routing::{get, post, put},
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, FromRow, PgPool, Postgres, QueryBuilder};

use super::{COLUMNS, FROM, PUBLIC_LINK, Row, artifact_id, expired, valid_artifact_id};
use crate::{
    error::ApiError,
    page,
    request::{self, Path, Query},
};

/// The searched text; it must match the `artifacts_search` index expression.
const SEARCHED: &str = "(a.title || E'\\n' || coalesce(a.text_content, ''))";
const FAVORITE: &str = ", coalesce(owner.favorite, false) AS favorite";
const OWNER_JOIN: &str = " LEFT JOIN artifact_owner owner ON owner.artifact_id = a.id";

pub(crate) fn machine_routes() -> Router<PgPool> {
    Router::new().route("/v1/artifacts", get(find))
}

pub(crate) fn reader_routes(sharing: bool) -> Router<PgPool> {
    Router::new()
        .route("/api/artifacts", get(reader_list))
        .route(
            "/api/artifacts/{id}",
            get(reader_show).layer(Extension(sharing)),
        )
}

pub(crate) fn owner_routes(pool: PgPool) -> Router {
    Router::new()
        .route("/api/artifacts/{id}/favorite", put(favorite))
        .route("/api/artifacts/{id}/open", post(opened))
        .with_state(pool)
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum View {
    #[default]
    Recent,
    Favorites,
    Shared,
}

#[derive(FromRow)]
struct LibraryRow {
    #[sqlx(flatten)]
    artifact: Row,
    #[sqlx(default)]
    favorite: bool,
}

impl LibraryRow {
    fn reader_json(&self) -> Value {
        let mut json = self.artifact.json();
        json["favorite"] = self.favorite.into();
        json
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    query: Option<String>,
    limit: Option<u16>,
    cursor: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    query: Option<String>,
    limit: u16,
    updated_at: DateTime<Utc>,
    id: String,
}

/// Lists artifacts, most recently updated first. A cursor carries the query and
/// limit, so it must be used alone.
async fn list(
    pool: &PgPool,
    request: ListQuery,
    maximum: u16,
    reader_view: Option<View>,
) -> Result<Value, ApiError> {
    let (query, limit, after, view) = match request {
        ListQuery {
            cursor: Some(cursor),
            query: None,
            limit: None,
        } => {
            let (cursor, view) = if reader_view.is_some() {
                let (cursor, view): (Cursor, View) = page::decode(&cursor)?;
                (cursor, Some(view))
            } else {
                (page::decode(&cursor)?, None)
            };
            if !valid_artifact_id(&cursor.id) {
                return Err(ApiError::malformed());
            }
            (
                cursor.query,
                page::limit(Some(cursor.limit), 20, maximum)?,
                Some((cursor.updated_at, cursor.id)),
                view,
            )
        }
        ListQuery {
            cursor: None,
            query,
            limit,
        } => (query, page::limit(limit, 20, maximum)?, None, reader_view),
        _ => return Err(ApiError::malformed()),
    };
    let terms = query
        .as_deref()
        .map(request::terms)
        .transpose()?
        .unwrap_or_default();
    let mut sql = QueryBuilder::<Postgres>::new(COLUMNS);
    sql.push(PUBLIC_LINK);
    if view.is_some() {
        sql.push(FAVORITE);
    }
    sql.push(FROM);
    if view.is_some() {
        sql.push(OWNER_JOIN);
    }
    sql.push(" WHERE true");
    match view {
        Some(View::Favorites) => {
            sql.push(" AND owner.favorite");
        }
        Some(View::Shared) => {
            sql.push(" AND a.share_token IS NOT NULL");
        }
        Some(View::Recent) if terms.is_empty() => {
            sql.push(
                " AND (a.media_type NOT LIKE 'image/%' OR owner.favorite OR a.share_token IS NOT NULL \
                 OR NOT EXISTS (SELECT 1 FROM artifact_image_references ref \
                                WHERE ref.image_id = a.id AND ref.embedded))",
            );
        }
        _ => {}
    }
    for term in &terms {
        sql.push(" AND ")
            .push(SEARCHED)
            .push(" ILIKE ")
            .push_bind(request::pattern(term));
    }
    if let Some((updated_at, id)) = &after {
        sql.push(" AND (a.updated_at, a.id) < (")
            .push_bind(updated_at)
            .push(", ")
            .push_bind(id)
            .push(")");
    }
    sql.push(" ORDER BY a.updated_at DESC, a.id DESC LIMIT ")
        .push_bind(i64::from(limit) + 1);
    let mut rows: Vec<LibraryRow> = sql
        .build_query_as()
        .fetch_all(pool)
        .await
        .map_err(ApiError::database("artifact.list"))?;
    let next_cursor = page::last(&mut rows, limit).map(|last| {
        let cursor = Cursor {
            query: query.clone(),
            limit,
            updated_at: last.artifact.updated_at,
            id: last.artifact.id.clone(),
        };
        match view {
            Some(view) => page::encode(&(cursor, view)),
            None => page::encode(&cursor),
        }
    });
    let artifacts: Vec<_> = rows
        .iter()
        .map(|row| match view {
            Some(_) => row.reader_json(),
            None => row.artifact.json(),
        })
        .collect();
    Ok(json!({"artifacts": artifacts, "next_cursor": next_cursor}))
}

async fn find(
    State(pool): State<PgPool>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(list(&pool, query, 50, None).await?))
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReaderListQuery {
    q: Option<String>,
    limit: Option<u16>,
    cursor: Option<String>,
    view: Option<View>,
}

async fn reader_list(
    State(pool): State<PgPool>,
    Query(ReaderListQuery {
        q,
        limit,
        cursor,
        view,
    }): Query<ReaderListQuery>,
) -> Result<Json<Value>, ApiError> {
    if cursor.is_some() && view.is_some() {
        return Err(ApiError::malformed());
    }
    let query = q.filter(|q| !q.trim().is_empty());
    Ok(Json(
        list(
            &pool,
            ListQuery {
                query,
                limit,
                cursor,
            },
            100,
            Some(view.unwrap_or_default()),
        )
        .await?,
    ))
}

async fn reader_show(
    State(pool): State<PgPool>,
    Path(id): Path<String>,
    Extension(sharing): Extension<bool>,
) -> Result<Json<Value>, ApiError> {
    let id = artifact_id(id)?;
    let artifact: Option<LibraryRow> = sqlx::query_as(AssertSqlSafe(format!(
        "{COLUMNS}{PUBLIC_LINK}{FAVORITE}{FROM}{OWNER_JOIN} WHERE a.id = $1"
    )))
    .bind(&id)
    .fetch_optional(&pool)
    .await
    .map_err(ApiError::database("artifact.show"))?;
    Ok(Json(match artifact {
        Some(artifact) => json!({"artifact": artifact.reader_json(), "sharing": sharing}),
        None => json!({"artifact": expired(&pool, &id).await?, "sharing": false}),
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Favorite {
    favorite: bool,
}

async fn favorite(
    State(pool): State<PgPool>,
    Path(id): Path<String>,
    request: Request,
) -> Result<StatusCode, ApiError> {
    let id = artifact_id(id)?;
    let Favorite { favorite } = request::json(request, 256).await?;
    let changed = sqlx::query(
        "INSERT INTO artifact_owner (artifact_id, favorite) \
         SELECT id, $2 FROM artifacts WHERE id = $1 FOR KEY SHARE \
         ON CONFLICT (artifact_id) DO UPDATE SET favorite = excluded.favorite",
    )
    .bind(id)
    .bind(favorite)
    .execute(&pool)
    .await
    .map_err(ApiError::database("artifact.favorite"))?;
    recorded(changed.rows_affected())
}

async fn opened(
    State(pool): State<PgPool>,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let id = artifact_id(id)?;
    let changed = sqlx::query(
        "INSERT INTO artifact_owner (artifact_id, last_opened_at) \
         SELECT id, statement_timestamp() FROM artifacts WHERE id = $1 FOR KEY SHARE \
         ON CONFLICT (artifact_id) DO UPDATE \
         SET last_opened_at = greatest(artifact_owner.last_opened_at, excluded.last_opened_at)",
    )
    .bind(id)
    .execute(&pool)
    .await
    .map_err(ApiError::database("artifact.open"))?;
    recorded(changed.rows_affected())
}

fn recorded(rows: u64) -> Result<StatusCode, ApiError> {
    if rows == 0 {
        Err(ApiError::not_found())
    } else {
        Ok(StatusCode::NO_CONTENT)
    }
}
