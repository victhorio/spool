import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"

test("scoped MCP uses the Antigravity source and can cancel while resolving a reader link", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "spool-agy-mcp-"))
  const socket = path.join(directory, "spool.sock")
  const conversation = "01234567-0000-0000-0000-000000000001"
  const childConversation = "01234567-0000-0000-0000-000000000002"
  const reader = "https://spool.example"
  const statusRequested = Promise.withResolvers<void>()
  const releaseStatus = Promise.withResolvers<void>()
  const releaseBatch = Promise.withResolvers<void>()
  const submissions: unknown[] = []
  const routes: string[] = []
  const server = Bun.serve({ unix: socket, async fetch(request) {
    const pathname = new URL(request.url).pathname
    if (pathname === "/local/status") {
      statusRequested.resolve()
      await releaseStatus.promise
      return Response.json({ url: reader })
    }
    expect(request.headers.get("authorization")).toBeNull()
    expect(request.headers.get("spool-runtime")).toBe("antigravity")
    routes.push(pathname)
    if (pathname === "/v1/delivery/machines") {
      const input = await request.json()
      if (input.machine) await releaseBatch.promise
      return Response.json({ machines: [] })
    }
    if (request.method === "GET") return Response.json({ request: pathname.split("/").at(-1), state: "queued" })
    const body = await request.json()
    submissions.push(body)
    return Response.json({ request: body.id, state: "queued" })
  } })
  const mcp = Bun.spawn([process.execPath, path.join(import.meta.dir, "spool-agy-mcp.ts"), socket], {
    env: {},
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
  })
  const lines = createInterface({ input: Readable.from(mcp.stdout) })
  const replies = lines[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await replies.next()).value!)
  const send = (method: string, id?: number, params?: object) => {
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    mcp.stdin.flush()
  }
  const tool = (id: number, name: string, args: object, sender = conversation) => send("tools/call", id, {
    name, arguments: args,
    _meta: { "antigravity.google/conversation_id": sender, "antigravity.google/root_conversation_id": conversation },
  })
  const message = (id: number, session: string, sender?: string) => tool(id, "send_message", { session, text: "Synthetic message" }, sender)

  try {
    send("initialize", 1, { protocolVersion: "2025-03-26" })
    expect((await next()).result).toMatchObject({
      protocolVersion: "2025-03-26", serverInfo: { name: "spool_delivery" },
    })
    message(2, "loopback/ses_target", childConversation)
    expect(JSON.parse((await next()).result.content[0].text)).toEqual({ error: { code: "session_unmanaged" } })
    expect(submissions).toEqual([])

    message(3, `${reader}/sessions/0/3950`)
    await statusRequested.promise
    send("notifications/cancelled", undefined, { requestId: 3 })
    send("ping", 4)
    expect(await next()).toMatchObject({ id: 4, result: {} })
    releaseStatus.resolve()

    message(5, "loopback/ses_target")
    const accepted = await next()
    expect(accepted.id).toBe(5)
    expect(accepted.result.isError).toBe(false)
    const request = JSON.parse(accepted.result.content[0].text).request
    expect(submissions).toEqual([{ id: request, from: conversation, session: "loopback/ses_target", text: "Synthetic message" }])
    tool(6, "list_machines", {})
    expect(JSON.parse((await next()).result.content[0].text)).toEqual({ machines: [] })
    tool(7, "delivery_status", { request })
    expect(JSON.parse((await next()).result.content[0].text)).toEqual({ request, state: "queued" })
    expect(routes).toEqual(["/v1/delivery/message", "/v1/delivery/machines", `/v1/delivery/${request}`])

    const batch = [10, 11, 12, 13, 14, 15, 16, 17, 18]
    for (const id of batch) tool(id, "list_machines", { machine: "loopback" })
    tool(18, "list_machines", { machine: "loopback" })
    expect(await next()).toMatchObject({ id: 18, error: { code: -32600 } })
    releaseBatch.resolve()
    const seen: number[] = []
    for (const _ of batch) {
      const reply = await next()
      expect(reply.error).toBeUndefined()
      expect(JSON.parse(reply.result.content[0].text)).toEqual({ machines: [] })
      seen.push(reply.id)
    }
    expect(seen.sort((a, b) => a - b)).toEqual(batch)
  } finally {
    releaseStatus.resolve()
    releaseBatch.resolve()
    lines.close()
    mcp.kill()
    await mcp.exited
    server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
})
