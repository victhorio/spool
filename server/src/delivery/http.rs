use axum::{
    Extension, Json, Router,
    extract::{Request, State},
    routing::{get, post},
};
use serde_json::{Value, json};

use super::*;
use crate::{
    auth::Source,
    request::{self, Path},
};

const MAX_BODY: usize = 6 * (MAX_TEXT + MAX_DIRECTORY + 2048);

pub(crate) fn machine_routes(mailbox: Mailbox) -> Router {
    Router::new()
        .route("/v1/poll", post(legacy_poll))
        .route("/v1/messages", post(send_from_agent))
        .route("/v1/delivery/poll", post(typed_poll))
        .route("/v1/delivery/machines", post(list))
        .route("/v1/delivery/start", post(start))
        .route("/v1/delivery/message", post(message))
        .route("/v1/delivery/{id}", get(delivery_status))
        .with_state(mailbox)
}

pub(crate) fn reader_routes() -> Router<Mailbox> {
    Router::new().route("/api/messages", post(send_from_owner))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyPoll {
    running: Vec<String>,
    delivered: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TypedPoll {
    running: Vec<String>,
    starts_enabled: bool,
    #[serde(default)]
    model_selection: bool,
    outcomes: Vec<Acknowledgement>,
}

fn valid_running(running: &[String]) -> bool {
    running.len() <= 100 && running.iter().all(|id| valid_id(id))
}

async fn legacy_poll(
    State(mailbox): State<Mailbox>,
    Extension(Source(source)): Extension<Source>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let poll: LegacyPoll = request::json(request, MAX_BODY).await?;
    if !valid_running(&poll.running) || poll.delivered.len() > 100 {
        return Err(ApiError::malformed());
    }
    presence::heartbeat(
        &mailbox.pool,
        source,
        Protocol::Legacy,
        &poll.running,
        false,
        false,
    )
    .await?;
    mailbox.acknowledge_legacy(source, &poll.delivered).await?;
    let messages: Vec<_> = mailbox
        .collect(source, Protocol::Legacy, false)
        .await?
        .into_iter()
        .map(|pending| wire(pending, Protocol::Legacy))
        .collect();
    Ok(Json(json!({ "messages": messages })))
}

async fn typed_poll(
    State(mailbox): State<Mailbox>,
    Extension(Source(source)): Extension<Source>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let poll: TypedPoll = request::json(request, MAX_BODY).await?;
    if !valid_running(&poll.running) || poll.outcomes.len() > 100 {
        return Err(ApiError::malformed());
    }
    presence::heartbeat(
        &mailbox.pool,
        source,
        Protocol::Typed,
        &poll.running,
        poll.starts_enabled,
        poll.model_selection,
    )
    .await?;
    mailbox.acknowledge(source, &poll.outcomes).await?;
    let commands: Vec<_> = mailbox
        .collect(source, Protocol::Typed, poll.model_selection)
        .await?
        .into_iter()
        .map(|pending| wire(pending, Protocol::Typed))
        .collect();
    Ok(Json(json!({ "commands": commands })))
}

fn wire(pending: Pending, protocol: Protocol) -> Value {
    let mut value = json!({
        "id": pending.id, "session": pending.session_id, "text": pending.text,
        "from": pending.sender_session_id.map(|session| json!({
            "session": session, "source": pending.sender_name,
        })),
    });
    if protocol == Protocol::Typed {
        value["kind"] = json!(pending.kind);
        value["replayed"] = json!(pending.replayed);
        value["expires_in_ms"] = json!(pending.expires_in_ms);
        if pending.kind == Kind::Start {
            value["directory"] = json!(pending.directory);
            if let Some(model) = pending.model {
                value["model"] = json!(model);
            }
        }
    }
    value
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OwnerMessage {
    session: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyMessage {
    session: String,
    text: String,
    from: String,
}

async fn send_from_owner(
    State(mailbox): State<Mailbox>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let message: OwnerMessage = request::json(request, MAX_BODY).await?;
    if !valid_text(&message.text) {
        return Err(ApiError::malformed());
    }
    let (id, status) = mailbox
        .legacy_message(&message.session, &message.text, None)
        .await?;
    Ok(Json(json!({ "id": id, "status": status })))
}

async fn send_from_agent(
    State(mailbox): State<Mailbox>,
    Extension(Source(source)): Extension<Source>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let message: LegacyMessage = request::json(request, MAX_BODY).await?;
    if !valid_text(&message.text) || !valid_id(&message.from) {
        return Err(ApiError::malformed());
    }
    let (id, status) = mailbox
        .legacy_message(
            &message.session,
            &message.text,
            Some((source, &message.from)),
        )
        .await?;
    Ok(Json(json!({ "id": id, "status": status })))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    id: Uuid,
    session: String,
    text: String,
    from: String,
}

async fn message(
    State(mailbox): State<Mailbox>,
    Extension(Source(source)): Extension<Source>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let message: Message = request::json(request, MAX_BODY).await?;
    if !valid_text(&message.text) || !valid_id(&message.from) {
        return Err(ApiError::malformed());
    }
    let tracked = Tracked::new(message.id, Kind::Message, &message);
    let receipt = mailbox
        .message(
            tracked,
            &message.session,
            &message.text,
            (source, &message.from),
        )
        .await?;
    Ok(receipt_value(receipt))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lookup {
    machine: Option<String>,
}

async fn list(
    State(mailbox): State<Mailbox>,
    Extension(Source(source)): Extension<Source>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let lookup: Lookup = request::json(request, 1024).await?;
    let selector = lookup
        .machine
        .as_deref()
        .map(SourceName::parse)
        .transpose()?;
    let machines = presence::machines(&mailbox.pool, Some(source), selector).await?;
    if machines.is_empty() && selector.is_some() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "machine_not_found"));
    }
    let more = machines.len() > 50;
    let machines: Vec<_> = machines
        .into_iter()
        .take(50)
        .map(|machine| {
            json!({
                "machine": machine.alias.unwrap_or_else(|| machine.id.to_string()),
                "online": machine.online,
                "capabilities": if machine.starts_enabled && machine.model_selection { &["message", "start", "start_with_model"][..] }
                    else if machine.starts_enabled { &["message", "start"][..] }
                    else if machine.protocol.is_some() { &["message"][..] }
                    else { &[][..] },
            })
        })
        .collect();
    Ok(Json(json!({ "machines": machines, "more": more })))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Start {
    id: Uuid,
    from: String,
    text: String,
    machine: String,
    directory: Option<String>,
    // Keep pre-upgrade request fingerprints stable when the model is omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
}

async fn start(
    State(mailbox): State<Mailbox>,
    Extension(Source(source)): Extension<Source>,
    request: Request,
) -> Result<Json<Value>, ApiError> {
    let start: Start = request::json(request, MAX_BODY).await?;
    if !valid_text(&start.text)
        || !valid_id(&start.from)
        || !start.directory.as_deref().is_none_or(valid_directory)
        || !start.model.as_deref().is_none_or(valid_model)
    {
        return Err(ApiError::malformed());
    }
    let tracked = Tracked::new(start.id, Kind::Start, &start);
    let receipt = mailbox
        .start(
            tracked,
            SourceName::parse(&start.machine)?,
            start.directory.as_deref(),
            start.model.as_deref(),
            &start.text,
            (source, &start.from),
        )
        .await?;
    Ok(receipt_value(receipt))
}

async fn delivery_status(
    State(mailbox): State<Mailbox>,
    Extension(Source(source)): Extension<Source>,
    Path(id): Path<Uuid>,
) -> Result<Json<Value>, ApiError> {
    Ok(receipt_value(mailbox.receipt(source, id).await?))
}

fn receipt_value(receipt: Receipt) -> Json<Value> {
    let mut value = json!({ "request": receipt.id, "state": receipt.state });
    if receipt.kind == Kind::Start && matches!(receipt.state.as_str(), "accepted" | "uncertain") {
        let qualified = reference::format(
            receipt.source_id,
            receipt.alias.as_deref(),
            &receipt.session_id,
            true,
        );
        let key = if receipt.state == "accepted" {
            "session"
        } else {
            "possible_session"
        };
        value[key] = json!(qualified);
    }
    if let Some(code) = receipt.failure {
        value["code"] = json!(code);
    }
    Json(value)
}
