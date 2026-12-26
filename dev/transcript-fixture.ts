export function decodeExport(text: string) {
  const lines = text.trimEnd().split("\n").map(line => JSON.parse(line))
  const records = []
  for (let index = 0; index < lines.length;) {
    const record = lines[index++]
    for (const field of ["info", "original", "rendering", "conversation_spans", "tool_spans"]) {
      if (!record[field]?.chunks) continue
      const end = index + record[field].chunks
      const chunks = lines.slice(index, end)
      record[field] = field.endsWith("_spans") ? chunks.flat() : chunks.join("")
      index = end
    }
    records.push(record)
  }
  return records
}

/** Near both the exact-evidence and HTTP capture limits, with a UTF-8 split and many spans. */
export function largeTranscript(session: string) {
  const original = { id: "entry", type: "synthetic", opaque: "\\".repeat(8 * 1024 * 1024 - 16 * 1024) + "🚀" }
  const info = { id: session, title: "Large exact export", opaque: "é".repeat(10 * 1024) }
  const rendering = "r".repeat(16 * 1024 - 1) + "📎" + "r".repeat(47 * 1024 * 1024 - 16 * 1024)
  const conversation_spans = Array.from({ length: 1050 }, (_, index) => [index, index + 1])
  const body = JSON.stringify({
    base_revision: null, format: "opencode.v2", upstream_version: "synthetic", collector_version: "synthetic",
    captured_at: "2023-01-01T10:30:30Z", info,
    upsert_messages: [original], message_order: [original.id],
    retrieval: {
      version: 1, repository: null, title: "Large exact export", activity: 0,
      messages: [{ id: original.id, role: "synthetic", text: rendering, conversation: "r\n".repeat(1049) + "r",
        conversation_spans, tools: "", tool_spans: [] }],
    },
  })
  return { body, info: JSON.stringify(info), original: JSON.stringify(original), rendering, conversation_spans }
}
