import { constants } from "node:fs"
import { type FileHandle, mkdtemp, open, rm, stat } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import {
  type Attachment, ArtifactError, maximumArtifactBytes, attachmentBatchType,
} from "./artifact-api"

export const pageTypes = {
  markdown: { mime: "text/markdown", extension: ".md", text: true },
  html: { mime: "text/html", extension: ".html", text: true },
  text: { mime: "text/plain", extension: ".txt", text: true },
  svg: { mime: "image/svg+xml", extension: ".svg", text: true },
  png: { mime: "image/png", extension: ".png", text: false },
  jpeg: { mime: "image/jpeg", extension: ".jpg", text: false },
  gif: { mime: "image/gif", extension: ".gif", text: false },
  webp: { mime: "image/webp", extension: ".webp", text: false },
} as const

export type PageType = keyof typeof pageTypes
export const inlinePageBytes = 8 * 1024
const formats = Object.values(pageTypes)
const extraExtensions = { ".markdown": pageTypes.markdown, ".htm": pageTypes.html, ".jpeg": pageTypes.jpeg }

export function pageFormat(mime: string) {
  const format = formats.find(type => type.mime === mime)
  if (!format) throw new ArtifactError("archive_unavailable")
  return format
}

function localPath(given: string): string {
  // Preserve symlink traversal before any `..` components in a supplied path.
  const file = given.startsWith("~/") ? `${homedir()}/${given.slice(2)}` : given
  if (!path.isAbsolute(file) || file.includes("\0")) {
    throw new ArtifactError("malformed_request", { reason: "path must be absolute or start with ~/" })
  }
  return file
}

async function fileSize(file: string): Promise<number> {
  const info = await stat(file).catch(() => { throw new ArtifactError("file_unreadable", { path: file }) })
  if (!info.isFile()) throw new ArtifactError("file_unreadable", { path: file })
  if (info.size > maximumArtifactBytes) throw new ArtifactError("payload_too_large")
  return info.size
}

/** A file that shrinks or grows must not change the boundaries of a framed upload. */
async function readExact(file: string, buffer: Uint8Array, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  try {
    // A local file can be replaced after its size check. Opening a FIFO must not block.
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size !== buffer.length) throw Error("File changed size")
      let offset = 0
      while (offset < buffer.length) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null)
        if (!bytesRead) throw Error("File ended early")
        offset += bytesRead
      }
      if ((await handle.stat()).size !== buffer.length) throw Error("File changed size")
    } finally {
      await handle.close()
    }
  } catch {
    signal?.throwIfAborted()
    throw new ArtifactError("file_unreadable", { path: file })
  }
}

export async function pageBody(input: { path?: string; content?: string; type?: PageType }, signal?: AbortSignal): Promise<RequestInit> {
  const explicit = input.type && pageTypes[input.type]
  if (input.content !== undefined) {
    if (!explicit || !explicit.text) {
      throw new ArtifactError("malformed_request", { reason: "inline content needs type markdown, html, text or svg" })
    }
    if (Buffer.byteLength(input.content) > maximumArtifactBytes) throw new ArtifactError("payload_too_large")
    return { body: input.content, headers: { "content-type": `${explicit.mime}; charset=utf-8` } }
  }

  const file = localPath(input.path!)
  const extension = path.extname(file).toLowerCase()
  const format = explicit ?? formats.find(type => type.extension === extension) ?? extraExtensions[extension as keyof typeof extraExtensions]
  if (!format) throw new ArtifactError("malformed_request", { reason: "unknown file extension; pass type" })
  const bytes = new Uint8Array(await fileSize(file))
  await readExact(file, bytes, signal)
  return { body: bytes, headers: { "content-type": format.mime } }
}

function validName(name: string): boolean {
  return typeof name === "string" && name !== "." && name !== ".." &&
    name.length > 0 && Buffer.byteLength(name) <= 255 && !/[/\\:\p{Cc}]/u.test(name)
}

export async function attachmentBody(paths: string[], signal?: AbortSignal): Promise<RequestInit> {
  const files = paths.map(localPath)
  const names = new Set<string>()
  const manifest = []
  let length = 0
  for (const file of files) {
    const name = path.basename(file)
    if (!validName(name)) throw new ArtifactError("malformed_request", { reason: "invalid attachment filename", name })
    if (names.has(name)) throw new ArtifactError("attachment_name_conflict", { name })
    names.add(name)
    const size = await fileSize(file)
    length += size
    if (length > maximumArtifactBytes) throw new ArtifactError("payload_too_large")
    const type = Bun.file(file).type.split(";", 1)[0] || "application/octet-stream"
    manifest.push({ name, type, size })
  }
  const header = Buffer.from(`${JSON.stringify(manifest)}\n`)
  if (header.length > 64 * 1024 || length + header.length > maximumArtifactBytes) throw new ArtifactError("payload_too_large")
  const body = new Uint8Array(length + header.length)
  body.set(header)
  let offset = header.length
  for (const [index, item] of manifest.entries()) {
    const end = offset + item.size
    await readExact(files[index]!, body.subarray(offset, end), signal)
    offset = end
  }
  return { body, headers: { "content-type": attachmentBatchType } }
}

export async function inTemporaryBundle<T>(write: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.resolve(tmpdir(), "spool-artifact-"))
    .catch(() => { throw new ArtifactError("file_write_failed") })
  try {
    return await write(dir)
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

function attachmentFromHeaders(response: Response): Omit<Attachment, "attachment_id"> {
  const disposition = response.headers.get("content-disposition")
  const encoded = /^attachment; filename\*=UTF-8''(.+)$/i.exec(disposition ?? "")?.[1]
  let name = ""
  if (encoded) {
    try { name = decodeURIComponent(encoded) } catch { throw new ArtifactError("download_incomplete") }
  }
  const type = response.headers.get("content-type")
  const length = response.headers.get("content-length")
  const size = length !== null && /^(0|[1-9][0-9]*)$/.test(length) ? Number(length) : -1
  if (!validName(name) || !type || size < 0 || size > maximumArtifactBytes) throw new ArtifactError("download_incomplete")
  return { name, type, size }
}

async function exclusive(file: string): Promise<FileHandle | undefined> {
  try {
    return await open(file, "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return
    throw new ArtifactError("file_write_failed")
  }
}

async function writeResponse(file: FileHandle, response: Response, size: number): Promise<void> {
  if (response.headers.get("content-length") !== String(size) || (!response.body && size !== 0)) {
    throw new ArtifactError("download_incomplete")
  }
  const reader = response.body?.getReader()
  let received = 0
  try {
    while (reader) {
      const { value, done } = await reader.read().catch(() => { throw new ArtifactError("download_incomplete") })
      if (done) break
      received += value.length
      if (received > size) throw new ArtifactError("download_incomplete")
      await file.writeFile(value).catch(() => { throw new ArtifactError("file_write_failed") })
    }
    if (received !== size) throw new ArtifactError("download_incomplete")
  } finally { reader?.releaseLock() }
}

export async function saveAttachment(
  dir: string, response: Response, expected?: Attachment,
): Promise<string> {
  try {
    const { name, type, size } = attachmentFromHeaders(response)
    if (expected && (name !== expected.name || type !== expected.type || size !== expected.size)) {
      throw new ArtifactError("download_incomplete", { attachment_id: expected.attachment_id })
    }
    let target = path.join(dir, name)
    let file = await exclusive(target)
    if (!file) {
      // The filesystem also rejects case and normalization aliases in a page bundle.
      if (expected) throw new ArtifactError("file_name_conflict", { name })
      target = path.join(await mkdtemp(path.join(dir, "file-")), name)
      file = await exclusive(target)
      if (!file) throw new ArtifactError("file_write_failed")
    }
    try {
      await writeResponse(file, response, size)
      return target
    } finally {
      await file.close()
    }
  } finally {
    // Also release the response if filesystem allocation or metadata validation failed.
    await response.body?.cancel().catch(() => {})
  }
}

export async function savePage(
  dir: string, extension: string, size: number, load: () => Promise<Response>,
): Promise<string> {
  // Reuse the temporary directory's random suffix so ordinary attachment names remain available.
  const target = path.join(dir, `${path.basename(dir)}${extension}`)
  const file = await exclusive(target)
  if (!file) throw new ArtifactError("file_write_failed")
  try {
    const response = await load()
    try {
      if (response.headers.get("content-type") !== "application/octet-stream") throw new ArtifactError("download_incomplete")
      await writeResponse(file, response, size)
      return target
    } finally {
      await response.body?.cancel().catch(() => {})
    }
  } finally {
    await file.close()
  }
}
