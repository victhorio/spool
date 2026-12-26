import { bounded, conversation, record, visible, type Outline } from "./outline"
export { bounded, visible } from "./outline"

/** Fields shared by native OpenCode exports and normalized Antigravity transcripts. */
export interface Transcript {
  info: { id: string; title?: string; location: { directory?: string }; time: { updated: number } }
  messages: { id: string }[]
}

export interface RetrievalMessage {
  id: string
  role: string
  text: string
  conversation: string
  tools: string
  conversation_spans: [number, number][]
  tool_spans: [number, number][]
  outline?: Outline
}

export interface Retrieval {
  version: 1
  title: string
  repository: string | null
  activity: number
  messages: RetrievalMessage[]
}

function redactedEntries(object: Record<string, unknown>): [string, unknown][] {
  const attachment = (typeof object.type === "string" && ["file", "image", "audio", "video", "input_audio", "Buffer"].includes(object.type)) ||
    typeof object.mime === "string" || typeof object.mediaType === "string" || object.encoding === "base64" || record(object.source).type === "inline"
  return Object.entries(object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => {
    const binary = (/^(base64|b64_json|bytes|binary)$/i.test(key) && (typeof item === "string" || Array.isArray(item))) || (key === "data" && attachment) ||
      (["uri", "url", "image_url"].includes(key) && typeof item === "string" && item.startsWith("data:"))
    return [visible(key), binary ? "[inline binary omitted]" : item]
  })
}

function textual(value: unknown): unknown {
  if (typeof value === "string") return visible(value)
  if (Array.isArray(value)) return value.map(textual)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(redactedEntries(record(value)).map(([key, item]) => [key, textual(item)]))
  }
  return value
}

function json(value: unknown): string { return JSON.stringify(value, null, 2) ?? "null" }

// Keep searched strings verbatim in the read text, including quotes, backslashes and control characters.
function evidence(value: unknown): string {
  return Array.from(evidenceParts(value, false)).join("")
}

function* evidenceParts(value: unknown, redact: boolean): Generator<string> {
  if (typeof value === "string") {
    yield redact ? visible(value) : value
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      yield `${index ? "\n" : ""}[${index + 1}]\n`
      yield* evidenceParts(item, redact)
    }
  } else if (value !== null && typeof value === "object") {
    const entries = redact ? Object.entries(Object.fromEntries(redactedEntries(record(value)))) : Object.entries(value)
    let separator = ""
    for (const [key, item] of entries) {
      yield `${separator}${key}:\n`
      yield* evidenceParts(item, redact)
      separator = "\n"
    }
  } else {
    yield json(value)
  }
}

function remainder(object: Record<string, unknown>, omit: string[]): string {
  return json(Object.fromEntries(Object.entries(object).filter(([key]) => !omit.includes(key))))
}

export function toolEvidence(value: unknown, budget: number): string | undefined {
  const message = record(value)
  const encoded: string[] = []
  let remaining = budget - 2
  const append = (value: unknown, part?: number) => {
    let item = JSON.stringify({ kind: "tool", part }).slice(0, -1) + ',"text":"' +
      (part === undefined ? "" : "[tool]\\n")
    remaining -= item.length + 2 + (encoded.length ? 1 : 0)
    let block = ""
    for (const piece of evidenceParts(value, true)) {
      const escaped = JSON.stringify(piece).slice(1, -1)
      remaining -= Buffer.byteLength(escaped)
      if (remaining < 0) return false
      block += escaped
      if (block.length >= 4096) {
        item += block
        block = ""
      }
    }
    item += block + '"}'
    if (remaining < 0) return false
    encoded.push(item)
    return true
  }
  if (message.type === "shell") {
    if (!append(message)) return
  } else if (message.type === "assistant" && Array.isArray(message.content)) {
    for (const [part, value] of message.content.entries()) {
      if (record(value).type === "tool" && !append(value, part)) return
    }
  }
  if (remaining >= 0) return `[${encoded.join(",")}]`
}

function renderTool(part: unknown): string { return `[tool]\n${evidence(part)}` }

export function projectMessage(value: unknown): RetrievalMessage {
  const { role, prose, outline } = conversation(record(value))
  const message = record(textual(value))
  const type = typeof message.type === "string" ? message.type : "unknown"
  const chunks: string[] = []
  const tools: string[] = []
  const conversation_spans: [number, number][] = []
  const tool_spans: [number, number][] = []
  let offset = 0
  const append = (chunk: string, search?: "conversation" | "tools") => {
    const start = offset
    chunks.push(chunk)
    offset += Buffer.byteLength(chunk)
    if (!search || !chunk) return
    const spans = search === "conversation" ? conversation_spans : tool_spans
    spans.push([start, offset])
    if (search === "tools") tools.push(chunk)
  }
  if (type === "assistant" && outline?.parts && Array.isArray(message.content)) {
    append("[assistant]\n")
    for (const [index, value] of message.content.entries()) {
      if (index) append("\n")
      const part = record(value)
      // Render even empty text parts. Only the shared classification decides
      // what is searchable, before the optional upload size check.
      const { kind } = outline.parts[index]!
      if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
        append(`[${part.type}]\n`)
        append(part.text, kind === "text" ? "conversation" : undefined)
        append(`\n${remainder(part, ["type", "text"])}`)
      } else if (kind === "tool") {
        append(renderTool(part), "tools")
      } else {
        append(json(value))
      }
    }
    append(`\n${remainder(message, ["type", "content"])}`)
  } else if (["user", "system", "synthetic", "skill"].includes(type) && typeof message.text === "string") {
    append(`[${type}]\n`)
    append(message.text, prose.length ? "conversation" : undefined)
    append(`\n${remainder(message, ["type", "text"])}`)
  } else if (type === "shell") {
    append("[shell]\n")
    append(evidence(message), "tools")
  } else if (type === "compaction" && typeof message.summary === "string") {
    const status = typeof message.status === "string" ? message.status : "unknown"
    append(`[compaction ${status}]\n${message.summary}\n${remainder(message, ["type", "summary"])}`)
  }
  // New public variants retain JSON evidence without guessing whether their fields are conversational text.
  else append(json(message))
  return {
    id: visible(String(message.id ?? "")),
    role,
    text: chunks.join(""),
    conversation: prose.join("\n"),
    tools: tools.join("\n"),
    conversation_spans,
    tool_spans,
    // Oversized outlines use the same disclosure as older exports. Never truncate a message.
    ...(outline && Buffer.byteLength(JSON.stringify(outline)) <= 4096 && { outline }),
  }
}

export function projectRetrieval(transcript: Transcript, upserts: Transcript["messages"], repository: string | null): Retrieval {
  const activity = transcript.info.time.updated
  return {
    version: 1,
    title: bounded(transcript.info.title ?? "", 4096),
    repository,
    activity: Number.isSafeInteger(activity) && Math.abs(activity) <= 8.64e15 ? activity : 0,
    messages: upserts.map(projectMessage),
  }
}
