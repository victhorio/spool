const maxLineBytes = 256 * 1024
export const revisionPattern = /^[1-9][0-9]{0,18}$/
const sourceReference = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/[^\0]+$/i

async function* lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  let pieces: Uint8Array[] = [], size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      let start = 0
      while (start < value.length) {
        const newline = value.indexOf(10, start)
        const end = newline < 0 ? value.length : newline + 1
        pieces.push(value.subarray(start, end))
        size += end - start
        if (size > maxLineBytes) throw Error("Oversized transcript line")
        if (newline >= 0) {
          if (pieces.length === 1) yield pieces[0]!
          else {
            const line = new Uint8Array(size)
            let offset = 0
            for (const piece of pieces) {
              line.set(piece, offset)
              offset += piece.length
            }
            yield line
          }
          pieces = []
          size = 0
        }
        start = end
      }
    }
    if (size) throw Error("Unterminated transcript record")
  } finally {
    // A second consumer of a teed response may still be reading.
    void reader.cancel().catch(() => {})
  }
}

type Digest = { update(data: Uint8Array): void; hex(): string }

type Segments = { chunks: number; kind: "text" | "spans" }

function spans(value: unknown): boolean {
  return Array.isArray(value) && value.every(span => Array.isArray(span) && span.length === 2 &&
    Number.isSafeInteger(span[0]) && Number.isSafeInteger(span[1]) && span[0] >= 0 && span[1] >= span[0])
}

function field(value: unknown, kind: Segments["kind"]): Segments | undefined {
  if (kind === "text" ? typeof value === "string" : spans(value)) return
  if (value && typeof value === "object" && Object.keys(value).length === 1 && "chunks" in value &&
      typeof value.chunks === "number" && Number.isSafeInteger(value.chunks) && value.chunks > 1) {
    return { chunks: value.chunks, kind }
  }
  throw Error("Invalid transcript field")
}

/** Verify the manifest, order and digest against the exact bytes being saved. */
export async function verifyTranscript(
  stream: ReadableStream<Uint8Array>,
  digest: Digest,
  expected: { session?: string; revision?: string },
  write?: (line: Uint8Array) => Promise<void>,
) {
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const ids = new Set<string>()
  let header: { session: string; revision: string; count: number } | undefined
  let footer = false, bytes = 0
  let segments: Segments[] = []
  let renderings_without_capture_digest = 0
  for await (const line of lines(stream)) {
    const value = JSON.parse(decoder.decode(line))
    if (footer) throw Error("Unexpected transcript data")
    const segment = segments[0]
    if (segment) {
      if (segment.kind === "text" ? typeof value !== "string" || !value.length : !spans(value) || !value.length) {
        throw Error("Invalid transcript chunk")
      }
      if (--segment.chunks === 0) segments.shift()
    } else if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw Error("Unexpected transcript data")
    } else if (!header) {
      const { session, revision, count } = value
      if (value.format !== "spool.transcript.v2" || typeof session !== "string" ||
          !sourceReference.test(session) || (expected.session && expected.session !== session) ||
          typeof revision !== "string" || !revisionPattern.test(revision) || (expected.revision && expected.revision !== revision) ||
          !Number.isSafeInteger(count) || count < 0) {
        throw Error("Invalid transcript manifest")
      }
      header = { session, revision, count }
      const info = field(value.info, "text")
      if (info) segments.push(info)
    } else if ("end" in value) {
      if (value.end !== header.count || ids.size !== header.count || value.sha256 !== digest.hex()) {
        throw Error("Transcript verification failed")
      }
      footer = true
    } else {
      if (ids.size >= header.count || value.index !== ids.size + 1 || typeof value.id !== "string" ||
          !value.id || ids.has(value.id) || (value.rendering === null
            ? value.rendering_verified !== null || value.conversation_spans !== null || value.tool_spans !== null
            : typeof value.rendering_verified !== "boolean")) {
        throw Error("Invalid transcript record")
      }
      if (value.rendering !== null && value.rendering_verified !== true) renderings_without_capture_digest++
      segments = [
        field(value.original, "text"),
        value.rendering === null ? undefined : field(value.rendering, "text"),
        value.conversation_spans === null ? undefined : field(value.conversation_spans, "spans"),
        value.tool_spans === null ? undefined : field(value.tool_spans, "spans"),
      ].filter(segment => segment !== undefined)
      ids.add(value.id)
    }
    if (!footer) digest.update(line)
    bytes += line.length
    if (write) await write(line)
  }
  if (!header || !footer) throw Error("Incomplete transcript")
  return { ...header, bytes, verified: true, renderings_without_capture_digest }
}
