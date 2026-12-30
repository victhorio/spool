import { type Archive, DaemonError } from "./archive"
import {
  type ArtifactIndex, type ArtifactList, type Attachment, type PageManifest, type PageReceipt,
  ArtifactError, artifactJson, artifactResponse, jsonRequest, maximumArtifactBytes, maximumAttachmentBatch,
  readerUrl, withQuery,
} from "./artifact-api"
import {
  type PageType, attachmentBody, inlinePageBytes, inTemporaryBundle, pageBody, pageFormat, pageTypes,
  saveAttachment, savePage,
} from "./artifact-files"
import { type Tool, toolError } from "./tools"

const string = { type: "string", minLength: 1 }
const entityId = (prefix: string, description: string) => ({
  ...string, pattern: `^${prefix}_[abcdefghijkmnpqrstuvwxyz23456789]{12}$`, description,
})
const artifact_id = entityId("art", "Artifact ID.")
const page_id = entityId("page", "Page ID.")
const attachment_id = entityId("att", "Attachment ID.")
const expected_revision = {
  ...string, pattern: "^[1-9][0-9]{0,18}$", description: "Page revision from the last read or successful write.",
}
const title = { ...string, maxLength: 256, description: "Short human-readable title (up to 256 UTF-8 bytes)." }
const file = { ...string, description: "Absolute path or ~/… to a local file." }
const body = {
  path: file,
  type: {
    type: "string", enum: Object.keys(pageTypes),
    description: "Required with content. With path, inferred from its extension unless supplied.",
  },
  content: { type: "string", description: "Inline text. Use type markdown, html, text or svg. Supply content or path." },
}
const cursor = { ...string, maxLength: 2048 }
const maximumToolResultBytes = 50 * 1024
const maximumEdits = 256
const edits = {
  type: "array", minItems: 1, maxItems: maximumEdits, description: "Exact text replacements in order. Each old string must match once.",
  items: {
    type: "object", additionalProperties: false, required: ["old", "new"],
    properties: { old: string, new: { type: "string" } },
  },
}

const definitions = {
  create_artifact: {
    description: "Create an empty artifact and return its artifact_id. Add a page to publish it.",
    properties: { title },
    required: ["title"],
  },
  find_artifacts: {
    description: "List recent artifacts or search titles, page text and attachment names. Returns grouped matches and next_cursor.",
    properties: {
      query: { ...string, maxLength: 512, description: "Up to 16 case-insensitive terms, all of which must match." },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      cursor: { ...cursor, description: "next_cursor from a previous find result. Supply it alone." },
    },
    required: [],
  },
  read_artifact: {
    description: "Read an artifact's index of ordered pages and attachments. Returns links and IDs for reading or editing them.",
    properties: {
      artifact_id,
      cursor: { ...cursor, description: "next_cursor from a previous index result for this artifact." },
    },
    required: ["artifact_id"],
  },
  update_artifact: {
    description: "Rename an artifact. Returns its artifact_id, title and link.",
    properties: { artifact_id, title },
    required: ["artifact_id", "title"],
  },
  add_page: {
    description: "Append a page to an artifact from a local path or inline text. Returns its page_id, revision and link.",
    properties: { artifact_id, title, ...body },
    required: ["artifact_id", "title"],
  },
  read_page: {
    description: "Read a page and its revision. Returns text inline up to 8 KiB with no bound attachments; otherwise returns a local path with its attachments alongside.",
    properties: { page_id },
    required: ["page_id"],
  },
  update_page: {
    description: "Rename, replace, edit or delete a page with a revision check. Title can accompany a replacement or edits. For deletion supply only page_id, expected_revision and delete: true.",
    properties: { page_id, expected_revision, title, ...body, edits, delete: { const: true, type: "boolean" } },
    required: ["page_id", "expected_revision"],
  },
  upload_attachments: {
    description: "Upload local files to an artifact in one batch. Returns attachment IDs and original filenames for use in page references.",
    properties: { artifact_id, paths: { type: "array", minItems: 1, maxItems: maximumAttachmentBatch, items: file } },
    required: ["artifact_id", "paths"],
  },
  download_attachments: {
    description: "Download up to 64 attachments by ID. Returns local paths preserving filenames in a private temporary directory.",
    properties: { attachment_ids: { type: "array", minItems: 1, maxItems: maximumAttachmentBatch, items: attachment_id } },
    required: ["attachment_ids"],
  },
} as const

type Operation = keyof typeof definitions
type Fields = {
  artifact_id?: string
  page_id?: string
  expected_revision?: string
  title?: string
  path?: string
  type?: PageType
  content?: string
  delete?: true
  edits?: { old: string; new: string }[]
  paths?: string[]
  attachment_ids?: string[]
  query?: string
  limit?: number
  cursor?: string
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function matches(value: unknown, pattern: string): value is string {
  return typeof value === "string" && new RegExp(pattern).test(value)
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0")
}

function validInput(operation: Operation, input: unknown): input is Fields {
  if (!object(input)) return false
  const keys = Object.keys(input)
  const { properties, required } = definitions[operation]
  if (keys.some(key => !Object.hasOwn(properties, key)) || required.some(key => !Object.hasOwn(input, key))) return false
  if ("artifact_id" in input && !matches(input.artifact_id, artifact_id.pattern)) return false
  if ("page_id" in input && !matches(input.page_id, page_id.pattern)) return false
  if ("expected_revision" in input && (!matches(input.expected_revision, expected_revision.pattern) ||
      BigInt(input.expected_revision) > 9223372036854775807n)) return false
  if ("title" in input && (!nonempty(input.title) || !input.title.trim() || Buffer.byteLength(input.title.trim()) > 256)) return false
  if ("path" in input && !nonempty(input.path)) return false
  if ("type" in input && (typeof input.type !== "string" || !Object.hasOwn(pageTypes, input.type))) return false
  if ("content" in input && typeof input.content !== "string") return false
  if ("delete" in input && input.delete !== true) return false
  if ("edits" in input && (!Array.isArray(input.edits) || !input.edits.length || input.edits.length > maximumEdits ||
      input.edits.some(edit => !object(edit) || Object.keys(edit).length !== 2 ||
        !nonempty(edit.old) || typeof edit.new !== "string" || edit.new.includes("\0")))) return false
  if ("paths" in input && (!Array.isArray(input.paths) || !input.paths.length ||
      input.paths.length > maximumAttachmentBatch || !input.paths.every(nonempty))) return false
  if ("attachment_ids" in input && (!Array.isArray(input.attachment_ids) || !input.attachment_ids.length ||
      input.attachment_ids.length > maximumAttachmentBatch || !input.attachment_ids.every(id => matches(id, attachment_id.pattern)))) return false
  if ("query" in input && (!nonempty(input.query) || !input.query.trim() ||
      Buffer.byteLength(input.query) > 512 || input.query.trim().split(/\s+/u).length > 16)) return false
  if ("limit" in input && (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50)) return false
  if ("cursor" in input && (!nonempty(input.cursor) || Buffer.byteLength(input.cursor) > cursor.maxLength)) return false

  if (operation === "find_artifacts" && "cursor" in input) return keys.length === 1
  if (operation !== "add_page" && operation !== "update_page") return true
  if ("delete" in input) return keys.length === 3
  const fromFile = "path" in input
  const inline = "content" in input
  if (fromFile && inline) return false
  if (inline && (!("type" in input) || !pageTypes[input.type as PageType].text)) return false
  if ("type" in input && !fromFile && !inline) return false
  if (operation === "add_page") return fromFile || inline
  if ("edits" in input && (fromFile || inline)) return false
  return "title" in input || "edits" in input || fromFile || inline
}

function pageReceipt(archive: Archive, page: PageReceipt) {
  const { page_id: id, title, revision } = page
  if (!matches(id, page_id.pattern) || !nonempty(title) || !matches(revision, expected_revision.pattern)) {
    throw new ArtifactError("archive_unavailable")
  }
  return { page_id: id, title, revision, url: readerUrl(archive, page.url) }
}

function getAttachment(archive: Archive, id: string, signal?: AbortSignal) {
  if (!matches(id, attachment_id.pattern)) throw new ArtifactError("archive_unavailable")
  return artifactResponse(archive, `/v1/attachments/${id}/content`, {}, signal, 120_000)
}

async function readPage(archive: Archive, id: string, signal?: AbortSignal) {
  const route = `/v1/pages/${id}`
  const page = await artifactJson<PageManifest>(archive, route, {}, signal)
  const { artifact_id, type, size, revision, has_public_link } = page
  if (page.page_id !== id || !matches(artifact_id, definitions.read_artifact.properties.artifact_id.pattern) ||
      typeof has_public_link !== "boolean" || !Number.isSafeInteger(size) || size < 0 || size > maximumArtifactBytes) {
    throw new ArtifactError("archive_unavailable")
  }

  const result = { artifact_id, ...pageReceipt(archive, page), type, has_public_link }
  const format = pageFormat(type)
  if (format.text && size <= inlinePageBytes && !page.attachments.length && !page.next_cursor &&
      typeof page.content === "string" && Buffer.byteLength(page.content) === size) {
    return { ...result, content: page.content }
  }

  const contentRoute = withQuery(`${route}/content`, { revision })
  const path = await inTemporaryBundle(async dir => {
    const saved = await savePage(dir, format.extension, size, () => artifactResponse(archive, contentRoute, {}, signal, 120_000))
    let part = page
    const cursors = new Set<string>()
    for (;;) {
      for (const item of part.attachments) {
        await saveAttachment(dir, await getAttachment(archive, item.attachment_id, signal), item)
      }
      const cursor = part.next_cursor
      if (!cursor) break
      if (cursors.has(cursor)) throw new ArtifactError("archive_unavailable")
      cursors.add(cursor)
      part = await artifactJson<PageManifest>(archive, withQuery(route, { cursor }), {}, signal)
      if (part.page_id !== id || part.revision !== revision) throw new ArtifactError("download_incomplete")
    }
    return saved
  }).catch(error => {
    if (error instanceof ArtifactError && error.code === "file_name_conflict") {
      throw new ArtifactError(error.code, { ...error.detail, ...result })
    }
    throw error
  })
  return { ...result, path }
}

async function execute(archive: Archive, operation: Operation, input: Fields, sessionID?: string, signal?: AbortSignal) {
  const artifact = `/v1/artifacts/${input.artifact_id}`
  const page = `/v1/pages/${input.page_id}`
  switch (operation) {
    case "create_artifact": {
      const result = await artifactJson<{ artifact_id: string }>(
        archive, withQuery("/v1/artifacts", { session: sessionID || undefined }),
        jsonRequest("POST", { title: input.title }), signal,
      )
      if (!matches(result.artifact_id, artifact_id.pattern)) throw new ArtifactError("archive_unavailable")
      return result
    }
    case "find_artifacts": {
      const route = withQuery("/v1/artifacts", {
        query: input.query, cursor: input.cursor, limit: input.limit?.toString(),
      })
      const found = await artifactJson<ArtifactList>(archive, route, {}, signal)
      return {
        artifacts: found.artifacts.map(item => ({ ...item, url: readerUrl(archive, `/artifacts/${item.artifact_id}`) })),
        next_cursor: found.next_cursor,
      }
    }
    case "read_artifact": {
      const index = await artifactJson<ArtifactIndex>(archive, withQuery(artifact, { cursor: input.cursor }), {}, signal)
      if (index.artifact_id !== input.artifact_id || !nonempty(index.title) || !Array.isArray(index.attachments)) {
        throw new ArtifactError("archive_unavailable")
      }
      return {
        ...index,
        url: readerUrl(archive, index.url),
        pages: index.pages.map(item => ({ ...item, ...pageReceipt(archive, item) })),
      }
    }
    case "update_artifact": {
      const result = await artifactJson<Pick<ArtifactIndex, "artifact_id" | "title" | "url">>(
        archive, artifact, jsonRequest("PATCH", { title: input.title }), signal,
      )
      if (result.artifact_id !== input.artifact_id || !nonempty(result.title)) throw new ArtifactError("archive_unavailable")
      return { ...result, url: readerUrl(archive, result.url) }
    }
    case "add_page": {
      const route = withQuery(`${artifact}/pages`, { title: input.title })
      const result = await artifactJson<PageReceipt>(archive, route, { method: "POST", ...await pageBody(input, signal) }, signal)
      return pageReceipt(archive, result)
    }
    case "read_page":
      return readPage(archive, input.page_id!, signal)
    case "update_page": {
      const { expected_revision, title, edits } = input
      if (input.delete) {
        return artifactJson<{ page_id: string }>(archive, page, jsonRequest("PATCH", { expected_revision, delete: true }), signal)
      }
      const result = input.path !== undefined || input.content !== undefined
        ? await artifactJson<PageReceipt>(archive, withQuery(page, { expected_revision, title }), { method: "PUT", ...await pageBody(input, signal) }, signal)
        : await artifactJson<PageReceipt>(archive, page, jsonRequest("PATCH", { expected_revision, title, edits }), signal)
      return pageReceipt(archive, result)
    }
    case "upload_attachments":
      return artifactJson<{ attachments: Attachment[] }>(
        archive, `${artifact}/attachments`, { method: "POST", ...await attachmentBody(input.paths!, signal) }, signal,
      )
    case "download_attachments":
      return inTemporaryBundle(async dir => {
        const attachments = []
        for (const attachment_id of input.attachment_ids!) {
          const response = await getAttachment(archive, attachment_id, signal)
          attachments.push({ attachment_id, path: await saveAttachment(dir, response) })
        }
        const result = { attachments }
        // OpenCode truncates long tool text. Keep every path available or roll back the batch.
        if (Buffer.byteLength(JSON.stringify(result)) > maximumToolResultBytes) throw new ArtifactError("response_too_large")
        return result
      })
  }
}

export async function runArtifact(archive: Archive, operation: Operation, raw: unknown, sessionID?: string, signal?: AbortSignal): Promise<string> {
  if (!validInput(operation, raw)) return toolError("malformed_request")
  try {
    return JSON.stringify(await execute(archive, operation, raw, sessionID, signal))
  } catch (error) {
    if (error instanceof DaemonError) throw error
    if (error instanceof ArtifactError) return toolError(error.code, error.detail)
    return toolError("archive_unavailable")
  }
}

export function artifactTools(): Tool[] {
  return (Object.keys(definitions) as Operation[]).map(name => ({
    name,
    description: definitions[name].description,
    input: { type: "object", additionalProperties: false, properties: definitions[name].properties, required: [...definitions[name].required] },
    run: (archive, input, context) => runArtifact(archive, name, input, context.sessionID, context.signal),
  }))
}
