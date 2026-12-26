import { configure } from "../plugin/src/config"
import { requestMessage } from "../plugin/src/messages"
import { requestReader } from "../plugin/src/retrieval"
import { toolError } from "../plugin/src/tools"
import { saveTranscript } from "../plugin/src/transcript"

const usage = `Usage: bun run spool <find|search|read|save|send>

Set SPOOL_URL and SPOOL_TOKEN_FILE and pass one JSON object on stdin.
See docs/cli.md for request fields and examples.`

async function run(): Promise<string> {
  const [command, ...args] = process.argv.slice(2)
  if (args.length || (command !== "find" && command !== "search" && command !== "read" && command !== "save" && command !== "send")) {
    return toolError("invalid_command", { usage })
  }

  let input: unknown
  try { input = JSON.parse(await Bun.stdin.text()) }
  catch { return toolError("malformed_request") }

  let archive
  try { archive = await configure({ url: process.env.SPOOL_URL, tokenFile: process.env.SPOOL_TOKEN_FILE }) }
  catch { return toolError("invalid_config", { message: "Set SPOOL_URL and SPOOL_TOKEN_FILE to a Spool URL and a readable source token file." }) }

  if (command === "save") return saveTranscript(archive, input, undefined, true)
  if (command !== "send") {
    // Older scripts can still explicitly request archive-wide tool search.
    const legacy = command === "find" && !!input && typeof input === "object" && "include_tools" in input && input.include_tools === true
    return requestReader(archive, command, input, { timeoutMs: 15_000, timeline: !legacy })
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return toolError("malformed_request")
  const { from, ...message } = input as Record<string, unknown>
  return requestMessage(archive, message, from)
}

if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(usage)
} else {
  const result = await run()
  console.log(result)
  if (JSON.parse(result)?.error) process.exitCode = 1
}
