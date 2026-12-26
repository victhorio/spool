/** Shared by capture and the reader for exports that predate projections. */
export type Marker =
  | { kind: "text" }
  | { kind: "tool"; name: string; failed?: true; preview?: string }
  | { kind: "file"; name?: string; mime?: string }
  | { kind: "reasoning" | "error" | "other" }

export interface Outline {
  /** In original content order for assistants, file order for users. */
  parts?: Marker[]
  agent?: string
  model?: string
  description?: string
  status?: string
  reason?: string
  preview?: string
}

/** Each prose span is a separate Markdown document, even without labels. */
export interface Conversation {
  role: string
  prose: string[]
  outline: Outline | null
}

type Document = Record<string, unknown>

export function record(value: unknown): Document {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Document : {}
}

export function visible(value: string): string { return value.toWellFormed().replaceAll("\0", "\\u0000") }

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
export function bounded(value: string, bytes: number): string {
  const prefix = visible(value.slice(0, bytes))
  if (prefix.length <= bytes && /^[\x00-\x7f]*$/.test(prefix)) return prefix
  const buffer = new Uint8Array(bytes)
  const { written } = encoder.encodeInto(prefix, buffer)
  return decoder.decode(buffer.subarray(0, written))
}

function label(value: unknown, bytes = 128) {
  return typeof value === "string" && value ? bounded(value, bytes) : undefined
}

export function toolPreview(input: unknown) {
  const fields = record(input)
  const value = typeof input === "string" ? input : [
    fields.filePath, fields.path, fields.command, fields.pattern, fields.query, fields.url,
  ].find(value => typeof value === "string" && value)
  if (typeof value !== "string" || /^\s*data:/i.test(value)) return
  const sample = visible(value.slice(0, 161))
  const prefix = bounded(sample, 160)
  return prefix.length < sample.length ? `${prefix}…` : prefix
}

export function fileMarker(value: unknown): Extract<Marker, { kind: "file" }> {
  const file = record(value)
  return { kind: "file", name: label(file.name, 256), mime: label(file.mime) }
}

export function toolMarker(value: unknown): Extract<Marker, { kind: "tool" }> {
  const part = record(value)
  const state = record(part.state)
  return {
    kind: "tool", name: label(part.name) || "Tool data", preview: toolPreview(state.input),
    ...(state.status === "error" && { failed: true }),
  }
}

function assistantMarker(value: unknown, prose: string[]): Marker {
  const part = record(value)
  if (part.type === "text" && typeof part.text === "string" && part.text) {
    prose.push(visible(part.text))
    return { kind: "text" }
  }
  if (part.type === "reasoning" && typeof part.text === "string") return { kind: "reasoning" }
  if (part.type === "file") return fileMarker(part)
  if (part.type === "tool") return toolMarker(part)
  return { kind: "other" }
}

export function conversation(message: Document): Conversation {
  const role = typeof message.type === "string" ? bounded(message.type, 256) : "unknown"
  const prose: string[] = []
  const outline = describe(message, prose) ?? null
  return { role, prose, outline }
}

function describe(message: Document, prose: string[]): Outline | undefined {
  switch (message.type) {
    case "assistant": {
      if (!Array.isArray(message.content)) return
      const parts = message.content.map(part => assistantMarker(part, prose))
      if (message.error != null) parts.push({ kind: "error" })
      return { parts, agent: label(message.agent) }
    }
    case "user":
      if (typeof message.text !== "string") return
      if (message.text) prose.push(visible(message.text))
      return { parts: Array.isArray(message.files) ? message.files.map(fileMarker) : [] }
    case "synthetic":
    case "system":
      return { description: label(message.description, 256) }
    case "agent-switched":
      return { agent: label(message.agent) }
    case "model-switched":
      return { model: label(record(message.model).id) }
    case "shell":
      return { status: label(message.status), preview: toolPreview(message.command) }
    case "compaction":
      return { status: label(message.status), reason: label(message.reason) }
  }
}
