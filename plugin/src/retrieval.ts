import { type Archive, archiveFetch, boundedText } from "./archive"
import { ambiguous, readerLink, validSession, type ReaderLink } from "./reference"
import { type Tool, toolError } from "./tools"

type Route = "find" | "search" | "read"
const maximumBytes = 24 * 1024
const string = { type: "string", minLength: 1 }
const session = { ...string, maxLength: 4096, description: "Session reference or Spool link, such as `ses_…`, `work-m5/ses_…` or `https://…/sessions/ses_…#12`. A link's `#12` is message 12." }
const revision = { ...string, maxLength: 19, pattern: "^[0-9]+$", description: "Revision from a previous result. Returns `session_changed` if the session has changed." }
const query = { ...string, maxLength: 512, description: "Up to 16 case-insensitive literal terms, all in one message." }
const include_tools = { type: "boolean", description: "Include tool calls and output alongside conversation and events." }
const integer = (maximum?: number, defaultValue?: number) => ({ type: "integer", minimum: 1, ...(maximum ? { maximum } : {}), ...(defaultValue ? { default: defaultValue } : {}) })
const definitions = {
  find: {
    name: "find_sessions",
    description: "Discover sessions by visible conversation, delegation and compaction. Returns direct links to matching evidence. To investigate tool output, select a session and use search_messages with include_tools.",
    properties: {
      query: { ...query, description: "Up to 16 case-insensitive literal terms, all in one title, session ID or message." },
      repository: { ...string, description: "Normalized host/path such as `github.com/owner/repo`. Excludes sessions with unknown repository." },
      limit: integer(50, 10),
    },
    required: [],
  },
  search: {
    name: "search_messages",
    description: "Find messages in one session that match `query`. Returns message indexes, links, excerpts and indexing coverage. Reasoning and attachments are never searched.",
    properties: { session, query, revision, include_tools, limit: integer(100, 20) },
    required: ["session", "query"],
  },
  read: {
    name: "read_messages",
    description: "Read conversation text, activity hints and links for messages `start` through `end` (1-based, inclusive). `start` defaults to a link's message or 1, and `end` to `start`. Use `next_cursor` for more.",
    properties: {
      session, revision, start: integer(100_000, 1), end: integer(100_000),
      entry: { ...string, maxLength: 512, description: "Source entry ID from a result. Supply its revision, without a numeric range." },
      include_details: { type: "boolean", default: false, description: "Read stored renderings or available detail for raw-only records, including tool calls and output." },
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
  if (keys.some((key) => !Object.hasOwn(definition.properties, key) &&
      !(route === "find" && key === "include_tools") && !(route === "read" && key === "passage")) ||
      definition.required.some((key) => !Object.hasOwn(input, key))) return false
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
    } else if (key === "entry") {
      if (!text(item, 512) || !validRevision(input.revision) || "start" in input || "end" in input) return false
    } else if (key === "passage") {
      if (!text(item, 8192) || !validRevision(input.revision)) return false
    } else if (!text(item, 1024)) return false
  }
  return !(route === "read" && typeof input.end === "number" && input.end < (typeof input.start === "number" ? input.start : 1))
}

type Json = Record<string, any>

/** A reader link given as `session` becomes its reference; for reads, its `#index` is the default message. */
function fromLink(route: Route, value: Json, link: ReaderLink): unknown {
  if (link.revision && value.revision !== undefined && value.revision !== link.revision) return undefined
  let anchor = {}
  if (route === "read") {
    if (link.entry && value.entry !== undefined && value.entry !== link.entry) return undefined
    if (link.passage !== undefined) anchor = { passage: link.passage }
    else if (!("start" in value) && !("end" in value)) {
      if (link.entry && link.revision) anchor = { entry: link.entry }
      else if (link.index) anchor = { start: link.index }
    }
  }
  return { ...value, session: link.session, ...(link.revision ? { revision: link.revision } : {}), ...anchor }
}

/** Callers supplying a deadline receive a distinct error when it expires. */
export async function requestReader(archive: Archive, route: Route, given: unknown, {
  signal, timeoutMs, timeline,
}: { signal?: AbortSignal; timeoutMs?: number; timeline?: boolean } = {}): Promise<string> {
  const value = given as Json
  const link = readerLink(archive, value?.session)
  if (route === "read" && link?.unverifiedPassage) return toolError("passage_changed")
  const input = link ? fromLink(route, value, link) : given
  if (!validInput(route, input)) return toolError("malformed_request")
  if (timeline && route === "find" && input.include_tools === true) {
    return toolError("scope_retired", { message: "Find a session by conversation first, then search tool evidence within that session." })
  }
  const body = route === "read" && !("cursor" in input)
    ? { include_details: false, ...input, ...(timeline || input.entry ? { timeline: true } : {}) } : input
  const request = route === "search" && timeline && !("cursor" in input) ? { ...body, timeline: true } : body
  const endpoint = route === "find" && (
    typeof input.cursor === "string" ? input.cursor.startsWith("d.") :
      timeline && input.include_tools !== true
  ) ? "discover" : route
  try {
    const response = await archiveFetch(archive, `/v1/agent/${endpoint}`, {
      method: "POST", body: JSON.stringify(request), timeout: timeoutMs ?? 5_000, signal,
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
      return toolError(["session_changed", "passage_changed", "not_indexed", "malformed_request", "not_found", "unauthorized", "timeline_pending", "response_too_large"].includes(code) ? code : "reader_unavailable")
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
    run: (input, context) => requestReader(archive, route, input, { signal: context.signal, timeline: true }),
  }))
}
