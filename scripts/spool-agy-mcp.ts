import path from "node:path"
import { createInterface } from "node:readline"
import { archiveForInput, daemonFailure } from "../plugin/src/archive"
import { messageTools } from "../plugin/src/messages"
import { validUUID } from "../plugin/src/reference"
import { toolError } from "../plugin/src/tools"

const socket = process.argv[2]
const capability = process.env.SPOOL_AGY_CAPABILITY ?? ""
if (!socket || !path.isAbsolute(socket) || !/^[a-f0-9]{64}$/.test(capability)) {
  process.exit(2)
}

const tools = messageTools()
const protocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const metadataPrefix = "antigravity.google/"

async function call(name: unknown, input: unknown, meta: Record<string, unknown> | undefined, signal: AbortSignal): Promise<string> {
  const conversation = meta?.[`${metadataPrefix}conversation_id`]
  if (!validUUID(conversation) || meta?.[`${metadataPrefix}root_conversation_id`] !== conversation) {
    return toolError("sender_unverified")
  }
  const tool = tools.find(tool => tool.name === name)
  if (!tool) return toolError("not_found")
  try {
    const archive = await archiveForInput(socket, input, signal)
    const fetch = archive.fetch
    archive.fetch = (route, init) => {
      const headers = new Headers(init.headers)
      headers.set("spool-agy-capability", capability)
      headers.set("spool-agy-conversation", conversation)
      return fetch(route, { ...init, headers })
    }
    return await tool.run(archive, input, { sessionID: conversation, signal })
  } catch (error) {
    return daemonFailure(error) ?? toolError("delivery_unavailable")
  }
}

function respond(id: string | number | null, fields: { result: unknown } | { error: { code: number; message: string } }) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...fields })}\n`)
}

const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity })
const pending = new Map<string | number, AbortController>()
for await (const line of input) {
  if (Buffer.byteLength(line) > 512 * 1024) {
    respond(null, { error: { code: -32600, message: "Request exceeds 512 KiB" } })
    continue
  }
  let request
  try { request = JSON.parse(line) }
  catch {
    respond(null, { error: { code: -32700, message: "Invalid JSON" } })
    continue
  }
  const id = request?.id
  if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
    respond(null, { error: { code: -32600, message: "Invalid request" } })
    continue
  }
  if (id === undefined) {
    if (request.method === "notifications/cancelled") pending.get(request.params?.requestId)?.abort()
    continue
  }
  if (typeof id !== "number" && typeof id !== "string") {
    respond(null, { error: { code: -32600, message: "Invalid request ID" } })
    continue
  }

  switch (request.method) {
    case "initialize": {
      const version = request.params?.protocolVersion
      respond(id, { result: {
        protocolVersion: protocolVersions.includes(version) ? version : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: "spool", version: "1" },
      } })
      break
    }
    case "ping":
      respond(id, { result: {} })
      break
    case "tools/list":
      respond(id, { result: {
        tools: tools.map(({ name, description, input: inputSchema }) => ({ name, description, inputSchema })),
      } })
      break
    case "tools/call": {
      if (pending.has(id) || pending.size >= 8) {
        respond(id, { error: { code: -32600, message: "Duplicate or too many pending tool calls" } })
        break
      }
      const controller = new AbortController()
      pending.set(id, controller)
      const params = request.params
      void call(params?.name, params?.arguments ?? {}, params?._meta, controller.signal).then(text => {
        if (!controller.signal.aborted) {
          respond(id, { result: { content: [{ type: "text", text }], isError: !!JSON.parse(text)?.error } })
        }
      }).finally(() => pending.delete(id))
      break
    }
    default:
      respond(id, { error: { code: -32601, message: "Method not found" } })
  }
}
for (const controller of pending.values()) controller.abort()
