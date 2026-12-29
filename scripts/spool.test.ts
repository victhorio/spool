import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const error = (status: number, code: string, detail = {}) => Response.json({ error: { code, ...detail } }, { status })

async function fixture(run: (
  call: (command: string, input: string, env?: Record<string, string>) => Promise<{ code: number; body: unknown }>,
  url: string,
  requests: { path: string; input: unknown }[],
) => Promise<void>, reply: (pathname: string, body: Record<string, unknown>, url: string) => Response | Promise<Response>) {
  const directory = await mkdtemp(path.join(tmpdir(), "spool-cli-"))
  const socket = path.join(directory, "spool.sock")
  const requests: { path: string; input: unknown }[] = []
  const url = "https://spool.example/spool"
  const server = Bun.serve({ unix: socket, async fetch(request) {
    server.timeout(request, 30)
    const { pathname, search } = new URL(request.url)
    if (pathname === "/local/status") return Response.json({ url })
    const input = await request.json() as Record<string, unknown>
    requests.push({ path: pathname + search, input })
    expect(request.headers.get("authorization")).toBeNull()
    expect(request.headers.get("spool-runtime")).toBeNull()
    expect(request.method).toBe("POST")
    expect(request.headers.get("content-type")).toBe("application/json")
    const response = await reply(pathname, input, url)
    const headers = new Headers(response.headers)
    headers.set("spool-reader-url", url)
    return new Response(response.body, { headers, status: response.status })
  } })
  try {
    await run(async (command, input, env = {}) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "spool", command], {
        cwd: path.resolve(import.meta.dir, ".."), stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
        env: { ...process.env, SPOOL_SOCKET: socket, ...env },
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(stderr).toBe("")
      return { code, body: JSON.parse(stdout) }
    }, url, requests)
  } finally {
    server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}

test("CLI finds archived sessions, searches a session, and reads a linked message or cursor", async () => {
  const session = "0/3950"
  await fixture(async (call, url, requests) => {
    const link = `${url}/sessions/${session}#2`
    expect(await call("find", '{"query":"quartz"}')).toEqual({
      code: 0, body: { sessions: [{ session, url: `${url}/sessions/${session}`, status: "idle" }], next_cursor: null },
    })
    expect((await call("find", '{"query":"quartz","include_tools":true}')).code).toBe(1)
    expect(await call("search", JSON.stringify({ session: link, query: "quartz" }))).toEqual({
      code: 0, body: { session, revision: "3", matches: [{ index: 2, url: link, excerpt: "quartz" }], next_cursor: null },
    })
    expect(await call("read", JSON.stringify({ session: link, revision: "3" }))).toEqual({
      code: 0, body: { session, revision: "3", messages: [{ index: 2, url: link, text: "quartz" }], next_cursor: "fixture-cursor" },
    })
    expect(await call("read", '{"cursor":"fixture-cursor"}')).toEqual({
      code: 0, body: { session, revision: "3", messages: [], next_cursor: null },
    })
    expect(await call("read", JSON.stringify({ session: link, include_details: true }))).toEqual({
      code: 0, body: { session, revision: "3", messages: [{ index: 2, url: link, text: "quartz\n[tool] exact output" }], next_cursor: "fixture-cursor" },
    })
    expect(await call("read", '{"cursor":"fixture-cursor","include_details":true}')).toEqual({
      code: 1, body: { error: { code: "malformed_request" } },
    })
    expect(requests).toEqual([
      { path: "/v1/agent/discover?refs=short", input: { query: "quartz" } },
      { path: "/v1/agent/search?refs=short", input: { session, query: "quartz", timeline: true } },
      { path: "/v1/agent/read?refs=short", input: { session, revision: "3", start: 2, include_details: false, timeline: true } },
      { path: "/v1/agent/read?refs=short", input: { cursor: "fixture-cursor" } },
      { path: "/v1/agent/read?refs=short", input: { session, start: 2, include_details: true, timeline: true } },
    ])
  }, (pathname, input, url) => {
    const root = `${url}/sessions/${session}`
    if (pathname === "/v1/agent/discover") return Response.json({ sessions: [{ session, url: root, status: "idle" }], next_cursor: null })
    if (pathname === "/v1/agent/search") return Response.json({ session, revision: "3", matches: [{ index: 2, url: `${root}#2`, excerpt: "quartz" }], next_cursor: null })
    return input.cursor
      ? Response.json({ session, revision: "3", messages: [], next_cursor: null })
      : Response.json({ session, revision: "3", messages: [{ index: 2, url: `${root}#2`, text: input.include_details ? "quartz\n[tool] exact output" : "quartz" }], next_cursor: "fixture-cursor" })
  })
})

test("CLI retrieval allows a slow response and reports its deadline on a stalled body", async () => {
  const page = { sessions: [], next_cursor: null }
  await fixture(async (call, _url, requests) => {
    const [slow, stalled] = await Promise.all([
      call("find", '{}'),
      call("read", '{"session":"ses_stalled"}'),
    ])
    expect(slow).toEqual({ code: 0, body: page })
    expect(stalled).toEqual({ code: 1, body: { error: { code: "reader_timeout" } } })
    expect(requests.map((request) => request.path).sort()).toEqual(["/v1/agent/discover?refs=short", "/v1/agent/read?refs=short"])
  }, async (pathname) => {
    if (pathname === "/v1/agent/read") {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"messages":[')) },
      }))
    }
    await Bun.sleep(6_000)
    return Response.json(page)
  })
}, 30_000)

test("CLI returns machine-readable errors for bad credentials and input", async () => {
  await fixture(async (call, _url, requests) => {
    expect(await call("invalid", "{}")).toMatchObject({ code: 1, body: { error: { code: "invalid_command" } } })
    expect(await call("find", "{")).toEqual({ code: 1, body: { error: { code: "malformed_request" } } })
    expect(await call("search", "{}")).toEqual({ code: 1, body: { error: { code: "malformed_request" } } })
    expect(await call("find", "{}", { SPOOL_SOCKET: "/missing-spool-daemon.sock" })).toMatchObject({ code: 1, body: { error: { code: "daemon_unavailable" } } })
    expect(await call("find", "{}")).toEqual({ code: 1, body: { error: { code: "unauthorized" } } })
    expect(requests).toEqual([{ path: "/v1/agent/discover?refs=short", input: {} }])
  }, () => error(401, "unauthorized"))
})

test("CLI sends as the owner and reports the reader's queue confirmation", async () => {
  const id = Bun.randomUUIDv7()
  const text = "Synthetic message"
  await fixture(async (call, url, requests) => {
    const send = (input: object) => call("send", JSON.stringify(input))
    const input = { session: `${url}/sessions/0/3950#2`, text }
    expect(await send(input)).toEqual({ code: 0, body: { id, status: "running" } })
    expect(await send({ session: "ses_unmanaged", text })).toEqual({ code: 1, body: { error: { code: "session_unmanaged" } } })
    expect(await send({ session: "ses_large", text })).toEqual({ code: 1, body: { error: { code: "payload_too_large" } } })
    expect(await send({ session: "ses_redirect", text })).toEqual({ code: 1, body: { error: { code: "delivery_outcome_unknown" } } })
    for (const from of ["ses_sender", null]) {
      expect(await send({ ...input, from })).toEqual({
        code: 1, body: { error: { code: "malformed_request", message: "Remove from. CLI messages are sent as the owner." } },
      })
    }
    expect(await send({ ...input, request: id })).toEqual({ code: 1, body: { error: { code: "malformed_request" } } })
    expect(requests).toEqual(["0/3950", "ses_unmanaged", "ses_large", "ses_redirect"].map(session => ({
      path: "/v1/delivery/owner", input: { session, text },
    })))
  }, (_pathname, input, url) => {
    if (input.session === "ses_unmanaged") return error(409, "session_unmanaged")
    if (input.session === "ses_large") return error(413, "payload_too_large")
    if (input.session === "ses_redirect") return Response.redirect(`${url}/unexpected`, 307)
    return Response.json({ id, status: "running" })
  })
})
