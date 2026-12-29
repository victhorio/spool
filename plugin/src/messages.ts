import { type Archive, archiveFetch, archiveForInput, boundedText, DaemonError } from "./archive"
import { ambiguous, readerLink, sessionReferenceDescription, validCompactSession, validNativeSession, validSession, validSourceAlias, validUUID } from "./reference"
import { maxRemoteModelBytes, validRemoteModel, validRemoteDirectory } from "./remote-starts"
import { type Tool, toolError } from "./tools"

const passed = ["malformed_request", "payload_too_large", "not_found", "session_offline", "session_unmanaged", "unauthorized"]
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

async function requestMessage(archive: Archive, input: unknown, from: unknown, signal?: AbortSignal): Promise<string> {
  const value = object(input, ["session", "text", "request"])
  const session = readerLink(archive, value?.session)?.session ?? value?.session
  const text = value?.text
  if (!validSession(session) || typeof from !== "string" || !from || from.includes("\0") ||
      Buffer.byteLength(from) > 512 || !textInput(text) ||
      (value?.request !== undefined && !validUUID(value.request))) return toolError("malformed_request")
  const id = (value?.request ?? Bun.randomUUIDv7()).toLowerCase()
  return tracked(archive, "message", { session, text, id, from }, signal, id)
}

export async function requestOwnerMessage(socket: string, input: unknown): Promise<string> {
  if (input && typeof input === "object" && Object.hasOwn(input, "from")) {
    return toolError("malformed_request", { message: "Remove from. CLI messages are sent as the owner." })
  }
  const value = object(input, ["session", "text"])
  if (!value || !textInput(value.text)) return toolError("malformed_request")
  const archive = await archiveForInput(socket, value)
  const session = readerLink(archive, value.session)?.session ?? value.session
  if (!validSession(session)) return toolError("malformed_request")
  return tracked(archive, "owner", { session, text: value.text })
}

async function tracked(
  archive: Archive, route: string, body: Record<string, unknown> | undefined,
  signal?: AbortSignal, request?: string,
): Promise<string> {
  const unknown = request || route === "owner"
    ? toolError("delivery_outcome_unknown", request ? { request } : {})
    : toolError("delivery_unavailable")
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
    if (route === "owner") {
      return validUUID(result.id) && (result.status === "idle" || result.status === "running") ? JSON.stringify(result) : unknown
    }
    if (result.request !== request || !["queued", "accepted", "legacy_acknowledged", "failed", "cancelled", "expired", "uncertain"].includes(result.state)) return unknown
    for (const field of ["session", "possible_session"] as const) {
      const refField = `${field}_ref`
      const native = result[field]
      const compact = result[refField]
      if (native !== undefined && !validNativeSession(native, true)) return unknown
      if (compact !== undefined) {
        if (native === undefined || !validCompactSession(compact)) return unknown
        result.machine ??= native.slice(0, native.indexOf("/"))
        result[field] = compact
        delete result[refField]
      }
    }
    if (result.session !== undefined) {
      result.url = `${archive.url}/sessions/${result.session.split("/").map(encodeURIComponent).join("/")}`
    }
    return JSON.stringify(result)
  } catch (error) {
    if (error instanceof DaemonError) throw error
    return unknown
  }
}

const requestProperty = { type: "string", description: "Reuse the same request ID only to retry this exact request after an uncertain result." }
const machineProperty = { type: "string", description: "Machine alias or source UUID." }
const textProperty = { type: "string", minLength: 1, description: "Prompt text, at most 64 KiB." }

export function messageTools(): Tool[] {
  return [{
    name: "send_message",
    description: "Send a prompt to a reachable session. It starts an idle agent or steers or queues a follow-up for a running one. Send messages when they help the recipient make progress. Avoid unnecessary acknowledgements and low-value back-and-forth. Returns a request ID; queued means Spool is waiting for the destination.",
    input: {
      type: "object", additionalProperties: false, required: ["session", "text"],
      properties: {
        session: { type: "string", minLength: 1, maxLength: 2048, description: sessionReferenceDescription },
        text: textProperty, request: requestProperty,
      },
    },
    run: (archive, input, context) => requestMessage(archive, input, context.sessionID, context.signal),
  }, {
    name: "list_machines",
    description: "Discover other machines, whether they are online, and whether they support messages, remote starts, or remote starts with an explicit model.",
    input: {
      type: "object", additionalProperties: false,
      properties: { machine: machineProperty },
    },
    run: async (archive, input, context) => {
      const value = object(input, ["machine"])
      if (!value || (value.machine !== undefined && !machineInput(value.machine))) return toolError("malformed_request")
      return tracked(archive, "machines", value, context.signal)
    },
  }, {
    name: "start_session",
    description: "Start a session on another online machine that allows starts. Returns a session reference and link when the destination accepts the task, otherwise a request ID to check.",
    input: {
      type: "object", additionalProperties: false, required: ["machine", "text"],
      properties: {
        machine: machineProperty, text: textProperty, request: requestProperty,
        directory: { type: "string", description: "An existing absolute directory or ~/path on the destination. Defaults to the destination user's home." },
        model: { type: "string", minLength: 3, maxLength: maxRemoteModelBytes,
          description: "Exact model on the destination in provider/model#variant form (variant optional). Omit to use the destination's default." },
      },
    },
    run: async (archive, input, context) => {
      const value = object(input, ["machine", "directory", "text", "request", "model"])
      if (!value || !machineInput(value.machine) ||
          (value.directory !== undefined && !validRemoteDirectory(value.directory)) || !textInput(value.text) ||
          (value.request !== undefined && !validUUID(value.request)) ||
          (value.model !== undefined && !validRemoteModel(value.model))) return toolError("malformed_request")
      const { machine, directory, text, model } = value
      const id = (value.request ?? Bun.randomUUIDv7()).toLowerCase()
      return tracked(archive, "start", { machine, directory, text, id, from: context.sessionID, model }, context.signal, id)
    },
  }, {
    name: "delivery_status",
    description: "Check a Spool message or remote start by request ID. Accepted means the destination accepted the prompt. If a start is accepted, returns its session reference and link.",
    input: { type: "object", additionalProperties: false, required: ["request"], properties: { request: { type: "string" } } },
    run: async (archive, input, context) => {
      const value = object(input, ["request"])
      if (!validUUID(value?.request)) return toolError("malformed_request")
      const id = value.request.toLowerCase()
      return tracked(archive, id, undefined, context.signal, id)
    },
  }]
}
