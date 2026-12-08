import { configure } from "../plugin/src/config"
import { requestMessage } from "../plugin/src/messages"
import { requestReader } from "../plugin/src/retrieval"
import { toolError } from "../plugin/src/tools"

const usage = `Usage: bun run spool <find|search|read|send>

Set SPOOL_URL and SPOOL_TOKEN_FILE and pass one JSON object on stdin.
See docs/cli.md for request fields and examples.`

async function run(): Promise<string> {
  const [command, ...args] = process.argv.slice(2)
  if (args.length || (command !== "find" && command !== "search" && command !== "read" && command !== "send")) {
    return toolError("invalid_command", { usage })
  }

  let input: unknown
  try { input = JSON.parse(await Bun.stdin.text()) }
  catch { return toolError("malformed_request") }

  let archive
  try { archive = await configure({ url: process.env.SPOOL_URL, tokenFile: process.env.SPOOL_TOKEN_FILE }) }
  catch { return toolError("invalid_config", { message: "Set SPOOL_URL and SPOOL_TOKEN_FILE to a Spool URL and a readable source token file." }) }

  if (command !== "send") return requestReader(archive, command, input, { timeoutMs: 15_000 })
  if (!input || typeof input !== "object" || Array.isArray(input)) return toolError("malformed_request")
  const { from, ...message } = input as Record<string, unknown>
  const result = await requestMessage(archive, message, from)
  if (JSON.parse(result).error?.code === "archive_unavailable") return toolError("send_outcome_unknown")
  return result
}

if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(usage)
} else {
  const result = await run()
  console.log(result)
  if (JSON.parse(result)?.error) process.exitCode = 1
}
