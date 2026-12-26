import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const token = `spool_v1.00000000-0000-4000-8000-000000000001.${"A".repeat(43)}`
const error = (status: number, code: string, detail = {}) => Response.json({ error: { code, ...detail } }, { status })

async function fixture(run: (
  call: (command: string, input: string, env?: Record<string, string>) => Promise<{ code: number; body: unknown }>,
  url: string,
  requests: { path: string; input: unknown }[],
) => Promise<void>, reply: (pathname: string, body: Record<string, unknown>, url: string) => Response | Promise<Response>) {
  const directory = await mkdtemp(path.join(tmpdir(), "spool-cli-"))
  const tokenFile = path.join(directory, "source.token")
  const requests: { path: string; input: unknown }[] = []
  const prefix = "/spool"
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, async fetch(request, server) {
    const fullPath = new URL(request.url).pathname
    expect(fullPath.startsWith(prefix + "/")).toBe(true)
    const pathname = fullPath.slice(prefix.length)
    const input = await request.json() as Record<string, unknown>
    requests.push({ path: pathname, input })
    if (request.headers.get("authorization") !== `Bearer ${token}`) return error(401, "unauthorized")
    expect(request.method).toBe("POST")
    expect(request.headers.get("content-type")).toBe("application/json")
    const url = server.url.origin + prefix
    if (pathname.startsWith("/v1/agent/")) expect(request.headers.get("spool-reader-url")).toBe(url)
    return reply(pathname, input, url)
  } })
  const url = server.url.origin + prefix
  try {
    await writeFile(tokenFile, `${token}\n`, { mode: 0o600 })
    await run(async (command, input, env = {}) => {
      const child = Bun.spawn([process.execPath, "run", "--silent", "spool", command], {
        cwd: path.resolve(import.meta.dir, ".."), stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
        env: { ...process.env, SPOOL_URL: url, SPOOL_TOKEN_FILE: tokenFile, ...env },
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(stderr).toBe("")
      expect(stdout).not.toContain(token)
      return { code, body: JSON.parse(stdout) }
    }, url, requests)
  } finally {
    server.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}

test("CLI finds archived sessions, searches a session, and reads a linked message or cursor", async () => {
  const session = "work-laptop/ses_synthetic"
  await fixture(async (call, url, requests) => {
    const link = `${url}/sessions/${session}#2`
    expect(await call("find", '{"query":"quartz"}')).toEqual({
      code: 0, body: { sessions: [{ session, url: `${url}/sessions/${session}`, status: "idle" }], next_cursor: null },
    })
    expect((await call("find", '{"query":"quartz","include_tools":true}')).code).toBe(0)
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
      { path: "/v1/agent/discover", input: { query: "quartz" } },
      { path: "/v1/agent/find", input: { query: "quartz", include_tools: true } },
      { path: "/v1/agent/search", input: { session, query: "quartz", timeline: true } },
      { path: "/v1/agent/read", input: { session, revision: "3", start: 2, include_details: false, timeline: true } },
      { path: "/v1/agent/read", input: { cursor: "fixture-cursor" } },
      { path: "/v1/agent/read", input: { session, start: 2, include_details: true, timeline: true } },
    ])
  }, (pathname, input, url) => {
    const root = `${url}/sessions/${session}`
    if (pathname === "/v1/agent/discover" || pathname === "/v1/agent/find") return Response.json({ sessions: [{ session, url: root, status: "idle" }], next_cursor: null })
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
    expect(requests.map((request) => request.path).sort()).toEqual(["/v1/agent/discover", "/v1/agent/read"])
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
    expect(await call("send", '{"session":"ses_target","text":"quartz"}')).toEqual({ code: 1, body: { error: { code: "malformed_request" } } })
    expect(await call("find", "{}", { SPOOL_URL: "http://spool.example" })).toMatchObject({ code: 1, body: { error: { code: "invalid_config" } } })
    expect(await call("find", "{}")).toEqual({ code: 1, body: { error: { code: "unauthorized" } } })
    expect(requests).toEqual([{ path: "/v1/agent/discover", input: {} }])
  }, () => error(401, "unauthorized"))
})

test("CLI sends once with the supplied sender and distinguishes rejection from unknown acceptance", async () => {
  const id = "00000000-0000-4000-8000-000000000002"
  const message = { from: "ses_sender", text: "A synthetic message.\nSecond line." }
  await fixture(async (call, url, requests) => {
    expect(await call("send", JSON.stringify({ ...message, session: "ses_offline" }))).toEqual({
      code: 1, body: { error: { code: "session_offline" } },
    })
    expect(await call("send", JSON.stringify({ ...message, session: `${url}/sessions/work-laptop/ses_target#2` }))).toEqual({
      code: 0, body: { id, status: "idle" },
    })
    expect(await call("send", JSON.stringify({ ...message, session: "ses_redirect" }))).toEqual({
      code: 1, body: { error: { code: "send_outcome_unknown" } },
    })
    expect(requests).toEqual(["ses_offline", "work-laptop/ses_target", "ses_redirect"].map((session) => ({
      path: "/v1/messages", input: { ...message, session },
    })))
  }, (_pathname, input, url) => {
    if (input.session === "ses_offline") return error(409, "session_offline")
    if (input.session === "ses_redirect") return Response.redirect(`${url}/unexpected`, 307)
    return Response.json({ id, status: "idle" })
  })
})
