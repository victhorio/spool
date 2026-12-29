import { type Archive, archiveFetch, boundedText } from "./archive"

export const maximumArtifactBytes = 32 * 1024 * 1024
export const maximumAttachmentBatch = 64
export const attachmentBatchType = "application/vnd.spool.attachment-batch"

export interface Attachment {
  attachment_id: string
  name: string
  type: string
  size: number
}

interface ArtifactReceipt {
  artifact_id: string
  title: string
  url: string
}

export interface PageReceipt {
  page_id: string
  title: string
  revision: string
  url: string
}

export interface ArtifactIndex extends ArtifactReceipt {
  pages: (PageReceipt & { type: string; size: number })[]
  attachments: Attachment[]
  next_cursor: string | null
  session?: string | null
  expired_at?: string | null
}

export interface PageManifest extends PageReceipt {
  artifact_id: string
  type: string
  size: number
  has_public_link: boolean
  content: string | null
  attachments: Attachment[]
  next_cursor: string | null
}

export interface ArtifactList {
  artifacts: (Omit<ArtifactReceipt, "url"> & {
    created_at: string
    updated_at: string
    matching_pages: Pick<PageReceipt, "page_id" | "title">[]
    matching_attachments: Pick<Attachment, "attachment_id" | "name">[]
    more_matching_pages?: boolean
    more_matching_attachments?: boolean
  })[]
  next_cursor: string | null
}

export class ArtifactError extends Error {
  constructor(readonly code: string, readonly detail: Record<string, unknown> = {}) {
    super(code)
  }
}

const passedErrors = new Set([
  "malformed_request", "not_found", "revision_conflict", "payload_too_large",
  "artifact_quota_exceeded", "unsupported_content_type", "invalid_content",
  "not_text", "edit_not_found", "edit_not_unique", "unauthorized", "busy",
  "try_again", "page_title_conflict", "page_edit_limit_exceeded", "attachment_name_conflict",
  "response_too_large", "export_busy",
])

export function withQuery(route: string, params: Record<string, string | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined) query.set(key, value)
  return query.size ? `${route}?${query}` : route
}

export function jsonRequest(method: string, value: object): RequestInit {
  return { method, body: JSON.stringify(value), headers: { "content-type": "application/json" } }
}

/** Use the configured reader origin for both relative and absolute API links. */
export function readerUrl(archive: Archive, url: string): string {
  const pathname = new URL(url, "http://spool").pathname
  const canonical = /\/artifacts\/art_[a-z0-9]{12}(?:\/pages\/page_[a-z0-9]{12})?$/.exec(pathname)?.[0]
  if (!canonical) throw new ArtifactError("archive_unavailable")
  return archive.url + canonical
}

export async function artifactResponse(
  archive: Archive, route: string, init: RequestInit, signal?: AbortSignal, timeout = 30_000,
): Promise<Response> {
  const result = await archiveFetch(archive, route, { ...init, signal, timeout })
  if (result.ok) return result

  const text = await boundedText(result, 4096)
  const value = text && JSON.parse(text).error
  const code = value?.code
  if (typeof code !== "string" || !passedErrors.has(code)) throw new ArtifactError("archive_unavailable")
  const detail: Record<string, unknown> = {}
  if (code === "revision_conflict" && typeof value.current_revision === "string") detail.current_revision = value.current_revision
  if (code.startsWith("edit_") && Number.isSafeInteger(value.edit)) detail.edit = value.edit
  if (code === "page_title_conflict" && typeof value.title === "string") detail.title = value.title
  if (code === "attachment_name_conflict" && typeof value.name === "string") detail.name = value.name
  throw new ArtifactError(code, detail)
}

export async function artifactJson<T>(
  archive: Archive, route: string, init: RequestInit = {}, signal?: AbortSignal,
): Promise<T> {
  if (typeof init.body === "string" && Buffer.byteLength(init.body) > maximumArtifactBytes) {
    throw new ArtifactError("payload_too_large")
  }
  const response = await artifactResponse(archive, route, init, signal, init.body != null ? 120_000 : 15_000)
  const text = await boundedText(response, 256 * 1024)
  if (text === undefined) throw new ArtifactError("response_too_large")
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ArtifactError("archive_unavailable")
  return value as T
}
