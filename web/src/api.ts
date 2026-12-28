import type { Conversation } from "../../transcript/outline"
import type { TimelineItem } from "../../transcript/timeline"

export type Document = Record<string, unknown>

export function object(value: unknown): value is Document {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export interface Session {
  source_id: string
  source_label: string
  session_id: string
  /** The archive's public session reference, such as `0/39501`. */
  session: string
  parent_session?: string
  fork_session?: string
  revision: string
  hit?: PassageHit
  info: Document
  received_at: string
  /** Whether its machine is online, and if so whether the session is running there. */
  status: "running" | "idle" | "offline"
}

export interface SessionPage {
  sessions: Session[]
  sources: { source_id: string; source_label: string }[]
  next_cursor: string | null
}

export function title(session: Session): string {
  return typeof session.info.title === "string" && session.info.title.trim() || "Untitled session"
}

export function sessionLink(session: Session) {
  return sessionHref(session.session, undefined, session.hit && { ...session.hit, revision: session.revision })
}

export interface Transcript extends Session {
  /** The latest messages loaded so far, starting at message `first_index`. */
  messages: ConversationMessage[]
  first_index: number
  earlier_cursor: string | null
  later_cursor?: string
  anchor_index?: number
  anchor_passage?: { part: number | null; kind: TimelineItem["kind"]; excerpt: string }
  children?: { sessions: { session: string; title: string }[]; more: boolean }
}

export type ConversationMessage = { id: string; index: number } &
  (Conversation | { raw: Document } | { role: string; agent?: string; timeline: TimelineItem[] })

/** A failed reader API request, with the error code the archive returned. */
export class ArchiveError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    /** Source-qualified native IDs when a bare ID is archived by several sources. */
    readonly candidates?: string[],
  ) {
    super(code ?? `HTTP ${status}`)
  }
}

export interface Artifact {
  id: string
  title: string
  type: string
  revision: string
  size: number
  source: string
  source_id: string
  source_label: string
  session: string | null
  session_id: string | null
  created_at: string
  updated_at: string
  expired_at?: undefined
}

export type ExpiredArtifact = Omit<Artifact, "expired_at"> & { expired_at: string }

/**
 * Calls the reader's own API. An expired Cloudflare Access session redirects
 * to its login, which only a navigation can follow, so the page reloads.
 */
export async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(path, { ...init, cache: "no-store", redirect: "manual" })
  if (response.type === "opaqueredirect") {
    window.location.reload()
    return new Promise<Response>(() => {})
  }
  if (!response.ok) {
    const error = (await response.json().catch(() => undefined))?.error
    const code = typeof error?.code === "string" ? error.code : undefined
    const candidates =
      code === "ambiguous_session" && Array.isArray(error.candidates)
        ? (error.candidates as unknown[]).filter((item) => typeof item === "string")
        : undefined
    throw new ArchiveError(response.status, code, candidates)
  }
  return response
}

/** Sends a message to a session on a machine that is online, as a prompt from the owner. */
export async function sendMessage(session: string, text: string): Promise<void> {
  await request("/api/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session, text }),
  })
}

export async function read<T>(path: string, signal?: AbortSignal): Promise<T> {
  return (await request(path, { signal })).json() as Promise<T>
}

export async function readText(path: string, signal?: AbortSignal): Promise<string> {
  return (await request(path, { signal })).text()
}

function encodeReference(reference: string): string {
  const separator = reference.indexOf("/")
  if (separator === -1) return encodeURIComponent(reference)
  return `${encodeURIComponent(reference.slice(0, separator))}/${encodeURIComponent(reference.slice(separator + 1))}`
}

/** The reader link to a session, or to its one-based message `index`. */
export type Citation = { revision: string } & ({ entry: string } | { passage: string })
export type PassageHit = { passage: string; excerpt: string }

export function sessionHref(reference: string, index?: number, citation?: Citation): string {
  const query = citation ? `?${new URLSearchParams({
    ...("entry" in citation ? { entry: citation.entry, revision: citation.revision }
      : { revision: citation.revision, passage: citation.passage }),
  })}` : ""
  return `/sessions/${encodeReference(reference)}${query}${index ? `#${index}` : ""}`
}

/** The session reference in a reader URL, if any. */
export function linkedSession(pathname: string): string | null {
  const encoded = /^\/sessions\/(.+)$/.exec(pathname)?.[1]
  try {
    return encoded ? encoded.split("/").map(decodeURIComponent).join("/") : null
  } catch {
    return null
  }
}

export function sessionPath(reference: string): string {
  return `/api/sessions/${encodeReference(reference)}`
}

export function messageDetailPath(
  session: Pick<Session, "source_id" | "session_id" | "revision">,
  index: number,
): string {
  return `/api/message-detail?${new URLSearchParams({
    source: session.source_id,
    session: session.session_id,
    revision: session.revision,
    index: String(index),
  })}`
}

export function sessionKey(session: Pick<Session, "source_id" | "session_id">): string {
  return `${session.source_id}/${session.session_id}`
}

export function sameSessionReference(reference: string | null, session: Session): boolean {
  return reference === session.session || reference === sessionKey(session)
}
