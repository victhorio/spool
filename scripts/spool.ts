import { archiveForInput, daemonFailure, daemonSocket } from "../plugin/src/archive"
import { requestMessage } from "../plugin/src/messages"
import { requestReader } from "../plugin/src/retrieval"
import { toolError } from "../plugin/src/tools"
import { saveTranscript } from "../plugin/src/transcript"

const usage = `Usage: bun run spool <find|search|read|save|send>

Pass one JSON object on stdin. Spool's background service must be running.
For session, use a Spool reference such as 0/39501, a reader link, or a native ID optionally prefixed by machine/.
See docs/cli.md for request fields and examples.`

async function run(): Promise<string> {
  const [command, ...args] = process.argv.slice(2)
  if (args.length || (command !== "find" && command !== "search" && command !== "read" && command !== "save" && command !== "send")) {
    return toolError("invalid_command", { usage })
  }

  let input: unknown
  try { input = JSON.parse(await Bun.stdin.text()) }
  catch { return toolError("malformed_request") }

  try {
    const archive = await archiveForInput(process.env.SPOOL_SOCKET ?? daemonSocket(), input)
    if (command === "save") return await saveTranscript(archive, input, undefined, true)
    if (command !== "send") return await requestReader(archive, command, input, { timeoutMs: 15_000 })
    if (!input || typeof input !== "object" || Array.isArray(input)) return toolError("malformed_request")
    const { from, ...message } = input as Record<string, unknown>
    return await requestMessage(archive, message, from)
  } catch (error) {
    const failure = daemonFailure(error)
    if (failure) return failure
    throw error
  }
}

if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(usage)
} else {
  const result = await run()
  console.log(result)
  if (JSON.parse(result)?.error) process.exitCode = 1
}
