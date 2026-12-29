import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { waitFor, command } from "./command"
import { LocalStack } from "./stack"
import { providerID, remoteModelRef } from "./retrieval-fixture/models"
import { buildDaemon } from "./spool-client"
import { packPlugin } from "./opencode"
import { openArchive } from "../plugin/src/archive"
import { saveTranscript } from "../plugin/src/transcript"
import { conversation, conversationLog, flightTranscript, logSteps } from "./antigravity"
import { archiveUrl } from "../scripts/client-config"

const repository = path.resolve(import.meta.dir, "..")
const executable = await buildDaemon()
// The daemon's Unix socket must fit even when the checkout is a deep worktree.
const root = await mkdtemp(path.join(await realpath(tmpdir()), "spool-daemon-"))
const stack = new LocalStack(root)
const config = path.join(root, "config")
const state = path.join(root, "state")
const home = path.join(root, "home")
const settings = path.join(root, "spool")
const project = path.join(root, "project")
const registration = path.join(state, "opencode", "service.json")
const abort = AbortSignal.timeout(120_000)
const env = {
  HOME: home, OPENCODE_TEST_HOME: home, PATH: process.env.PATH,
  SPOOL_SOCKET: path.join(settings, "spool.sock"),
  GIT_CEILING_DIRECTORIES: root,
  XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_DATA_HOME: path.join(root, "data"),
  XDG_CACHE_HOME: path.join(root, "cache"), OPENCODE_CONFIG_DIR: config,
  OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_FILEWATCHER_DISABLE: "1", OPENCODE_DISABLE_FFF: "1",
}
let daemon: ReturnType<typeof Bun.spawn> | undefined
let proxy: ReturnType<typeof Bun.serve> | undefined
const releaseRequests = Promise.withResolvers<void>()
let held = 0

try {
  await stack.up()
  proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request, server) {
    server.timeout(request, 0)
    const target = new URL(request.url)
    if (target.pathname === "/v1/artifacts" && target.search === "?fixture=hold") {
      held++
      await releaseRequests.promise
      return Response.json({ artifacts: [], next_cursor: null })
    }
    return fetch(`${stack.url}${target.pathname}${target.search}`, {
      method: request.method, headers: request.headers, body: request.body, redirect: "error", signal: abort,
    })
  } })
  await Promise.all([home, config, project, settings].map(dir => mkdir(dir, { mode: 0o700 })))
  const port = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const number = port.port
  port.stop(true)
  await command(["opencode", "service", "set", "port", String(number)], home, env)
  const plugin = path.join(repository, "dev/retrieval-fixture")
  await Bun.write(path.join(config, "opencode.json"), JSON.stringify({
    model: `${providerID}/availability`, plugins: [
      { package: plugin, options: { remoteModelDirectory: project, modelDelayMs: 9_200 } },
      { package: await packPlugin(root) },
    ],
  }))
  const opencode = Bun.which("opencode")!
  const receiver = await stack.source("receiver")
  const sender = await stack.source("sender")
  const agy = await stack.source("antigravity")
  const tokenFile = path.join(settings, "source.token")
  await writeFile(tokenFile, receiver.token, { mode: 0o600 })
  const agyToken = path.join(settings, "agy.token")
  await writeFile(agyToken, agy.token, { mode: 0o600 })
  await writeFile(path.join(settings, "allow-remote-starts"), "", { mode: 0o600 })
  const configFile = path.join(settings, "config.json")
  const url = archiveUrl(proxy.url.origin.replace("127.0.0.1", "localhost"))
  const settingsData = { url, tokenFile, sourceAlias: "blood-worker", antigravity: { tokenFile: agyToken, sourceAlias: "blood-agy" } }
  const startDaemon = async (program: string) => {
    await Bun.write(configFile, JSON.stringify({ ...settingsData, opencode: program }))
    await command([executable, "check-config", configFile], home, env)
    return Bun.spawn([executable, "daemon", settings], { env, cwd: home, stdout: "inherit", stderr: "inherit" })
  }
  const agyLog = path.join(home, ".gemini/antigravity-cli/brain", conversation, ".system_generated/logs/transcript_full.jsonl")
  const archivedAgy = flightTranscript(conversation)
  archivedAgy.messages.pop()
  const previous = await fetch(`${stack.url}/v1/sync/sessions/${conversation}/snapshot`, {
    method: "POST", headers: { authorization: `Bearer ${agy.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      base_revision: null, format: "antigravity.v1", upstream_version: "unknown", collector_version: "synthetic",
      captured_at: new Date().toISOString(), info: archivedAgy.info,
      message_order: archivedAgy.messages.map(message => message.id), upsert_messages: archivedAgy.messages,
    }),
  })
  assert.equal(previous.status, 201)
  const reencodedLog = conversationLog.replace('{"path":"launch.ts"}', '{ "path" : "launch.ts" }')
  assert.notEqual(reencodedLog, conversationLog)
  await Bun.write(agyLog, reencodedLog + logSteps(
    { step_index: 5, type: "USER_INPUT", content: "Report back about the cutover." },
    { step_index: 6, type: "PLANNER_RESPONSE", content: "The archive retained the earlier turn." },
  ))

  assert.equal(await Service.discover({ file: registration }), undefined)
  daemon = await startDaemon(path.join(root, "opencode-unavailable"))
  const agyData = await waitFor("Antigravity capture without OpenCode", async () => {
    const value = await stack.sql(`select json_agg(payload order by position) from messages where source_id = '${agy.source_id}' and session_id = '${conversation}'`)
    const messages = value ? JSON.parse(value) as unknown[] : undefined
    return messages?.length === 5 ? messages : undefined
  }, 15_000, abort)
  assert.deepEqual(agyData.slice(0, 3), archivedAgy.messages)
  const priorEvidence = await stack.sql(
    `SELECT payload::text FROM messages WHERE source_id = '${agy.source_id}' AND session_id = '${conversation}' AND message_id = 'step-1'`,
  )
  assert.equal(priorEvidence, JSON.stringify(archivedAgy.messages[1]))
  assert.doesNotMatch(JSON.stringify(agyData), /hidden-/)
  assert.equal(await Service.discover({ file: registration }), undefined)
  assert.equal((await stat(env.SPOOL_SOCKET)).mode & 0o777, 0o600)
  console.log("PASS: Antigravity extends an existing archive with OpenCode unavailable")
  daemon.kill()
  await daemon.exited
  daemon = await startDaemon(opencode)
  const endpoint = await waitFor("OpenCode started by Spool", () => Service.discover({ file: registration }), 60_000, abort)
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const archive = async (route: string, body: unknown, token = sender.token) => {
    const response = await fetch(`${stack.url}${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: abort,
    })
    return response.json()
  }
  const machines = () => archive("/v1/delivery/machines", { machine: receiver.source_id })
  await waitFor("online Spool daemon", async () => {
    const result = await machines()
    return result.machines?.[0]?.capabilities?.includes("start_with_model") ? true : undefined
  }, 30_000, abort)
  const localSender = "synthetic_sender"
  void archive("/v1/delivery/poll", { running: [localSender], starts_enabled: false, outcomes: [] }).catch(() => {})
  await waitFor("synthetic sender return route", async () => {
    const result = await archive("/v1/delivery/machines", { machine: sender.source_id }, receiver.token)
    return result.machines?.[0]?.online || undefined
  }, 5_000, abort)
  assert.deepEqual(await client.debug.location.list(), [])
  const text = "Synthetic Blood cold-start transcript 🚀"
  const id = Bun.randomUUIDv7()
  const input = { id, from: localSender, machine: receiver.source_id, directory: project, text, model: remoteModelRef }
  const sentAt = performance.now()
  const offered = await archive("/v1/delivery/start", input)
  const started = offered.state === "queued" ? await waitFor("cold model after a delivery retry", async () => {
    const reply = await fetch(`${stack.url}/v1/delivery/${offered.request}`, {
      headers: { authorization: `Bearer ${sender.token}` }, signal: abort,
    })
    const result = await reply.json()
    return result.state !== "queued" ? result : undefined
  }, 20_000, abort) : offered
  const startMs = Math.round(performance.now() - sentAt)
  assert.equal(started.state, "accepted", JSON.stringify(started))
  assert.match(started.session_ref, /^0\/[1-9]\d*$/)
  const sessionID = started.session.split("/")[1]
  await client.experimental.session.wait({ sessionID }, { signal: abort })
  const original = await client.experimental.session.export({ sessionID })
  assert.equal(original.info.location.directory, project)
  assert.equal(original.messages.filter(message => message.type === "user" && message.text.endsWith(text)).length, 1)
  assert.equal((await archive("/v1/delivery/start", input)).session, started.session)
  const find = await waitFor("cold-start transcript uploaded and searchable", async () => {
    const result = await archive("/v1/agent/discover", { query: text })
    return result.sessions?.find((match: { session: string }) => match.session === started.session) as { session: string } | undefined
  }, 25_000, abort).catch(async error => {
    console.error("Capture rows:", await stack.sql(`select session_id, revision, archive_title from sessions`))
    console.error("Discovery:", await archive("/v1/agent/discover", { query: text }))
    throw error
  })
  assert.equal(find.session, started.session)
  const row = await stack.sql(`select count(*) from messages where source_id = '${receiver.source_id}' and session_id = '${sessionID}' and retrieval_text is not null`)
  assert.equal(row, "0")
  const rss = await command(["/bin/ps", "-o", "rss=", "-p", String(daemon.pid)])
  console.log(`Remote acceptance: ${startMs} ms; transcript searchable: ${Math.round(performance.now() - sentAt)} ms; Spool RSS: ${Math.round(Number(rss) / 1024)} MiB`)
  const localArchive = await openArchive(path.join(settings, "spool.sock"))
  const transcript = path.join(root, "session.ndjson")
  const slow = [1, 2].map(() => localArchive.fetch("/v1/artifacts?fixture=hold", { signal: abort }))
  try {
    await waitFor("two interactive workers occupied", async () => held === 2 || undefined, 5000, abort)
    const incomplete = connect(env.SPOOL_SOCKET)
    try {
      await new Promise<void>((resolve, reject) => {
        incomplete.once("connect", resolve)
        incomplete.once("error", reject)
      })
      incomplete.write("GET /local/status HTTP/1.1\r\n")
      assert.equal((await openArchive(env.SPOOL_SOCKET, AbortSignal.timeout(500))).url, url)
    } finally {
      incomplete.destroy()
    }
    const receipt = JSON.parse(await saveTranscript(localArchive, { session: started.session_ref, path: transcript }, abort, true))
    assert.equal(receipt.verified, true, JSON.stringify(receipt))
    assert.equal(receipt.session, `${receiver.source_id}/${sessionID}`)
  } finally {
    releaseRequests.resolve()
    await Promise.all(slow.map(async response => assert.ok((await response).ok)))
  }
  console.log("PASS: daemon status stays responsive during incomplete headers; verified exports bypass slow archive calls")
  const found = await client.rpc.call({ rpcID: "spool-retrieval-fixture", method: "execute", location: { directory: project },
    input: { tool: "spool_find_sessions", input: { query: text }, sessionID } })
  assert.ok(found.output && typeof found.output === "object" && "content" in found.output && typeof found.output.content === "string")
  assert.equal(JSON.parse(found.output.content).sessions[0].session, started.session_ref)
  console.log("PASS: Spool started OpenCode, received a remote task with zero Locations, and uploaded the original transcript for discovery")
} finally {
  releaseRequests.resolve()
  proxy?.stop(true)
  if (daemon && daemon.exitCode === null) {
    daemon.kill()
    await daemon.exited
  }
  try {
    if (await Service.discover({ file: registration })) await Service.stop({ file: registration })
    await stack.down(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
