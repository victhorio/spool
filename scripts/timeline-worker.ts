import { projectTimeline } from "../plugin/src/timeline"
import { bounded, record } from "../plugin/src/outline"
import { toolEvidence } from "../plugin/src/projection"

const responseBytes = 64 * 1024 * 1024
// The original JSON has a 16 MiB limit. Numbering large structured tool
// results can expand much further; keep that optional index work bounded.
const toolBytes = 16 * 1024 * 1024

// Frame on LF, not readline's Unicode line separators. Payloads are JSON-escaped
// strings so an original multiline document still occupies one request.
let pending: string[] = []
for await (const chunk of Bun.stdin.stream().pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))) {
  const lines = chunk.split("\n")
  const rest = lines.pop()!
  for (const line of lines) {
    pending.push(line)
    const request = JSON.parse(pending.join(""))
    pending = []
    let encoded = '{"unsupported":true}'
    try {
      const message = record(JSON.parse(request.payload))
      const role = typeof message.type === "string" ? bounded(message.type, 256) : "unknown"
      const agent = role === "assistant" && typeof message.agent === "string" ? bounded(message.agent, 128) : undefined
      const items = projectTimeline(request.format, message)
      const core = JSON.stringify({ role, agent, items })
      const budget = responseBytes - Buffer.byteLength(core) - ',"tools":}\n'.length
      if (budget >= 0) {
        encoded = core
        // Tool text is optional. Its budget cannot displace speech or events.
        try {
          const tools = toolEvidence(message, Math.min(budget, toolBytes))
          if (tools !== undefined) encoded = `${core.slice(0, -1)},"tools":${tools}}`
        } catch {}
      }
    } catch {}
    process.stdout.write(`${encoded}\n`)
  }
  if (rest) pending.push(rest)
}
if (pending.length) throw new Error("Unterminated projection request")
