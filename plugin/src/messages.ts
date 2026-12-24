import { type Archive, archiveFetch, boundedText } from "./archive"
import { validSourceAlias, validUUID } from "./config"
import { ambiguous, readerLink, validSession } from "./reference"
import { maxRemoteModelBytes, parseRemoteModel, validRemoteDirectory } from "./remote-starts"
import { type Tool, toolError } from "./tools"

const passed = ["malformed_request", "not_found", "session_offline", "unauthorized"]
const trackedErrors = [...passed, "machine_not_found", "machine_offline", "start_unsupported", "start_disabled", "model_selection_unsupported", "same_machine",
  "target_unavailable", "request_conflict", "request_expired", "request_clock_skew", "session_purged"]

function object(input: unknown, keys: string[]): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key))) return
  return input as Record<string, unknown>
}

function textInput(text: unknown): text is string {
  return typeof text === "string" && !!text.trim() && !text.includes("\0") && Buffer.byteLength(text) <= 64 * 1024
}

function machineInput(value: unknown): boolean {
  return validSourceAlias(value) || validUUID(value)
}

/** Requests acceptance of one message and returns the archive's delivery ID and target status. */
export async function requestMessage(archive: Archive, input: unknown, from: unknown, signal?: AbortSignal): Promise<string> {
  const value = object(input, ["session", "text"])
  const session = readerLink(archive, value?.session)?.session ?? value?.session
  const text = value?.text
  if (!validSession(session) || typeof from !== "string" || !from || from.includes("\0") ||
      Buffer.byteLength(from) > 512 || !textInput(text)) return toolError("malformed_request")
  try {
    const response = await archiveFetch(archive, "/v1/messages", {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ session, text, from }), timeout: 10_000, signal,
    })
    const raw = await boundedText(response, 24 * 1024)
    if (raw === undefined) return toolError("send_outcome_unknown")
    const parsed = JSON.parse(raw) as { id?: string; status?: string; error?: { code?: string } }
    if (response.ok) {
      if (typeof parsed.id !== "string" || !parsed.id || (parsed.status !== "idle" && parsed.status !== "running")) return toolError("send_outcome_unknown")
      return JSON.stringify({ id: parsed.id, status: parsed.status })
    }
    const code = parsed.error?.code
    if (code === "ambiguous_session") return ambiguous(response.status, parsed.error!, "send_outcome_unknown")
    return toolError(typeof code === "string" && passed.includes(code) ? code : "send_outcome_unknown")
  } catch { return toolError("send_outcome_unknown") }
}

async function tracked(
  archive: Archive, route: string, body: Record<string, unknown> | undefined,
  signal: AbortSignal, request?: string,
): Promise<string> {
  const unknown = request ? toolError("delivery_outcome_unknown", { request }) : toolError("delivery_unavailable")
  try {
    const response = await archiveFetch(archive, `/v1/delivery/${route}`, {
      method: body ? "POST" : "GET", headers: { "content-type": "application/json", accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined, timeout: route === "start" ? 20_000 : 8_000, signal,
    })
    const raw = await boundedText(response, 24 * 1024)
    if (raw === undefined) return unknown
    const result = JSON.parse(raw)
    if (!response.ok) {
      const code = result.error?.code
      if (code === "ambiguous_session") return ambiguous(response.status, result.error, "delivery_outcome_unknown")
      return trackedErrors.includes(code) ? toolError(code) : unknown
    }
    if (route === "machines") return Array.isArray(result.machines) ? JSON.stringify(result) : unknown
    if (result.request !== request || !["queued", "accepted", "legacy_acknowledged", "failed", "cancelled", "expired", "uncertain"].includes(result.state)) return unknown
    if (result.possible_session !== undefined && !validSession(result.possible_session, true)) return unknown
    if (result.session !== undefined) {
      if (!validSession(result.session, true)) return unknown
      result.url = `${archive.url}/sessions/${result.session.split("/").map(encodeURIComponent).join("/")}`
    }
    return JSON.stringify(result)
  } catch { return unknown }
}

const requestProperty = { type: "string", description: "Reuse the same request ID only to retry this exact request after an uncertain result." }
const machineProperty = { type: "string", description: "Machine alias or source UUID." }
const textProperty = { type: "string", minLength: 1, description: "Prompt text, at most 64 KiB." }

export function messageTools(archive: Archive): Tool[] {
  return [{
    name: "send_message",
    description: "Send a prompt to another session on an online machine. It starts an idle agent or steers a running one. Send only when the user asks or the recipient needs to act. Returns a request ID; queued means Spool accepted it, not OpenCode.",
    input: {
      type: "object", additionalProperties: false, required: ["session", "text"],
      properties: {
        session: { type: "string", minLength: 1, maxLength: 2048, description: "Session reference or Spool link, such as `ses_…` or `work-m5/ses_…`." },
        text: textProperty, request: requestProperty,
      },
    },
    run: async (input, context) => {
      const value = object(input, ["session", "text", "request"])
      const session = readerLink(archive, value?.session)?.session ?? value?.session
      if (!value || !validSession(session) || !textInput(value.text) ||
          (value.request !== undefined && !validUUID(value.request))) return toolError("malformed_request")
      const id = (value.request ?? Bun.randomUUIDv7()).toLowerCase()
      return tracked(archive, "message", { session, text: value.text, id, from: context.sessionID }, context.signal, id)
    },
  }, {
    name: "list_machines",
    description: "Discover other machines, whether they are online, and whether they support messages, remote starts, or remote starts with an explicit model.",
    input: {
      type: "object", additionalProperties: false,
      properties: { machine: machineProperty },
    },
    run: async (input, context) => {
      const value = object(input, ["machine"])
      if (!value || (value.machine !== undefined && !machineInput(value.machine))) return toolError("malformed_request")
      return tracked(archive, "machines", value, context.signal)
    },
  }, {
    name: "start_session",
    description: "Start a new OpenCode session with a task on another online machine that allows starts. Returns a session reference and link when OpenCode accepts the task, otherwise a request ID to check.",
    input: {
      type: "object", additionalProperties: false, required: ["machine", "text"],
      properties: {
        machine: machineProperty, text: textProperty, request: requestProperty,
        directory: { type: "string", description: "An existing absolute directory or ~/path on the destination. Defaults to the destination user's home." },
        model: { type: "string", minLength: 3, maxLength: maxRemoteModelBytes,
          description: "Exact model on the destination in provider/model#variant form (variant optional). Omit to use the destination's default." },
      },
    },
    run: async (input, context) => {
      const value = object(input, ["machine", "directory", "text", "request", "model"])
      if (!value || !machineInput(value.machine) ||
          (value.directory !== undefined && !validRemoteDirectory(value.directory)) || !textInput(value.text) ||
          (value.request !== undefined && !validUUID(value.request)) ||
          (value.model !== undefined && !parseRemoteModel(value.model))) return toolError("malformed_request")
      const { machine, directory, text, model } = value
      const id = (value.request ?? Bun.randomUUIDv7()).toLowerCase()
      return tracked(archive, "start", { machine, directory, text, id, from: context.sessionID, model }, context.signal, id)
    },
  }, {
    name: "delivery_status",
    description: "Check a Spool message or remote start by request ID. Accepted means OpenCode accepted the prompt; it does not mean the agent finished. If a start is accepted, returns its session reference and link.",
    input: { type: "object", additionalProperties: false, required: ["request"], properties: { request: { type: "string" } } },
    run: async (input, context) => {
      const value = object(input, ["request"])
      if (!validUUID(value?.request)) return toolError("malformed_request")
      const id = value.request.toLowerCase()
      return tracked(archive, id, undefined, context.signal, id)
    },
  }]
}
