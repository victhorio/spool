import { type Archive, archiveFetch, boundedText } from "./archive"
import { ambiguous, readerLink, validSession } from "./reference"
import { type Tool, toolError } from "./tools"

type Route = "find" | "search" | "read"
const maximumBytes = 24 * 1024
const string = { type: "string", minLength: 1 }
const session = { ...string, maxLength: 2048, description: "Session reference or Spool link, such as `ses_…`, `work-m5/ses_…` or `https://…/sessions/ses_…#12`. A link's `#12` is message 12." }
const revision = { ...string, maxLength: 19, pattern: "^[0-9]+$", description: "Revision from a previous result. Returns `session_changed` if the session has changed." }
const query = { ...string, maxLength: 512, description: "Up to 16 case-insensitive literal terms, all in one message." }
const include_tools = { type: "boolean", description: "Search tool calls and output in addition to user and assistant text." }
const integer = (maximum?: number, defaultValue?: number) => ({ type: "integer", minimum: 1, ...(maximum ? { maximum } : {}), ...(defaultValue ? { default: defaultValue } : {}) })
const definitions = {
  find: {
    name: "find_sessions",
    description: "Find archived sessions across machines. Returns references, links, titles, status (`running`, `idle` or `offline`) and matching excerpts when available. `coverage` counts sessions across the whole archive.",
    properties: {
      query: { ...query, description: "Up to 16 case-insensitive literal terms, all in one title, session ID or message." },
      repository: { ...string, description: "Normalized host/path such as `github.com/owner/repo`. Excludes sessions with unknown repository." },
      include_tools, limit: integer(50, 10),
    },
    required: [],
  },
  search: {
    name: "search_messages",
    description: "Find messages in one session that match `query`. Returns message indexes, links and excerpts. Reasoning and attachments are never searched.",
    properties: { session, query, revision, include_tools, limit: integer(100, 20) },
    required: ["session", "query"],
  },
  read: {
    name: "read_messages",
    description: "Read conversation text, activity hints and links for messages `start` through `end` (1-based, inclusive). `start` defaults to a link's message or 1, and `end` to `start`. Use `next_cursor` for more.",
    properties: {
      session, revision, start: integer(100_000, 1), end: integer(100_000),
      include_details: { type: "boolean", default: false, description: "Read the full transcript text, including tool calls and output." },
    },
    required: ["session"],
  },
}

function validRevision(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,19}$/.test(value) && BigInt(value) > 0 && BigInt(value) <= 9223372036854775807n
}

export function validInput(route: Route, value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const input = value as Record<string, unknown>
  const keys = Object.keys(input)
  const text = (item: unknown, max: number) => typeof item === "string" && !!item && !item.includes("\0") && Buffer.byteLength(item) <= max
  if ("cursor" in input) return keys.length === 1 && text(input.cursor, 8192)
  const definition = definitions[route]
  if (keys.some((key) => !Object.hasOwn(definition.properties, key)) || definition.required.some((key) => !Object.hasOwn(input, key))) return false
  for (const [key, item] of Object.entries(input)) {
    if (key === "query") {
      if (typeof item !== "string" || item.includes("\0") || Buffer.byteLength(item) > 512 || item.trim().split(/\s+/u).filter(Boolean).length > 16 || !item.trim()) return false
    } else if (key === "include_tools" || key === "include_details") {
      if (typeof item !== "boolean") return false
    } else if (["limit", "start", "end"].includes(key)) {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1 || item > (key === "limit" ? route === "find" ? 50 : 100 : 100_000)) return false
    } else if (key === "revision") {
      if (!validRevision(item)) return false
    } else if (key === "session") {
      if (!validSession(item)) return false
    } else if (!text(item, 1024)) return false
  }
  return !(route === "read" && typeof input.end === "number" && input.end < (typeof input.start === "number" ? input.start : 1))
}

type Json = Record<string, any>

/** A reader link given as `session` becomes its reference; for reads, its `#index` is the default message. */
function fromLink(archive: Archive, route: Route, input: unknown): unknown {
  const value = input as Json
  const link = readerLink(archive, value?.session)
  if (!link) return input
  return { ...value, session: link.session, ...(route === "read" && link.index && !("start" in value) && !("end" in value) ? { start: link.index } : {}) }
}

/** Callers supplying a deadline receive a distinct error when it expires. */
export async function requestReader(archive: Archive, route: Route, given: unknown, {
  signal, timeoutMs,
}: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  const input = fromLink(archive, route, given)
  if (!validInput(route, input)) return toolError("malformed_request")
  const body = route === "read" && !("cursor" in input) ? { include_details: false, ...input } : input
  try {
    const response = await archiveFetch(archive, `/v1/agent/${route}`, {
      method: "POST", body: JSON.stringify(body), timeout: timeoutMs ?? 5_000, signal,
      // The reader URL lets results link to the reader within the server's page budget.
      headers: { "content-type": "application/json", accept: "application/json", "spool-reader-url": archive.url },
    })
    const raw = await boundedText(response, maximumBytes)
    if (raw === undefined) return toolError("response_too_large")
    const parsed = JSON.parse(raw)
    const code = parsed?.error?.code
    if (code === "ambiguous_session") return ambiguous(response.status, parsed.error, "reader_unavailable")
    if (!response.ok) {
      if (code === "session_changed" && validRevision(parsed?.error?.current_revision)) return toolError(code, { current_revision: parsed.error.current_revision })
      return toolError(["session_changed", "not_indexed", "malformed_request", "not_found", "unauthorized"].includes(code) ? code : "reader_unavailable")
    }
    return raw
  } catch (error) {
    if (timeoutMs !== undefined && !signal?.aborted && error instanceof DOMException && error.name === "TimeoutError") {
      return toolError("reader_timeout")
    }
    return toolError("reader_unavailable")
  }
}

export function retrievalTools(archive: Archive): Tool[] {
  return (["find", "search", "read"] as const).map((route) => ({
    name: definitions[route].name,
    description: definitions[route].description,
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...definitions[route].properties,
        cursor: { ...string, maxLength: 8192, description: route === "read"
          ? "A match's `read_cursor` to jump to the evidence, or `next_cursor` to continue reading. Supply it alone."
          : "`next_cursor` from a previous result, given without other arguments." },
      },
    },
    run: (input, context) => requestReader(archive, route, input, { signal: context.signal }),
  }))
}
