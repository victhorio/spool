import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildAgyMcp } from "../scripts/build-agy-mcp"
import { allowedMarker, deniedMarker, fixtureClock, isolateAgy, scriptedGemini } from "./agy-fixture"
import { flightTranscript } from "./antigravity"
import { command, waitFor } from "./command"
import { packPlugin, startOpenCode } from "./opencode"
import { providerID } from "./retrieval-fixture/models"
import { attachDaemon, daemonDirectory, socketPath } from "./spool-client"
import { RetrievalRuntime } from "./retrieval-fixture/runtime"
import type { Source } from "./stack"

interface Delivery {
  state?: string
  session?: string
  request?: string
  code?: string
  error?: { code: string }
}

interface Registration {
  id: string
  session: string
  instance: string
}

const repository = path.resolve(import.meta.dir, "..")
const root = await realpath(await mkdtemp(path.join(tmpdir(), "sa-")))
const stack = new RetrievalRuntime(root, repository)
const stopSignals = stack.handleSignals()
const ocRoot = path.join(root, "oc")
const project = path.join(ocRoot, "project-a")
const checkout = path.join(ocRoot, "linked-worktree")
const home = path.join(ocRoot, "home")
const settings = daemonDirectory(ocRoot)
const socket = socketPath(ocRoot)
let host: Awaited<ReturnType<typeof startOpenCode>> | undefined
let gemini: ReturnType<typeof scriptedGemini> | undefined
let capturePaused = true
let lostRegistration: { request: Registration; polled: boolean; confirmed: boolean } | undefined
let lostAcceptance: { request: string; seen: () => void } | undefined
let dropOffer: string | undefined
let passed = false
const proxy = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request, server) {
    server.timeout(request, 0)
    const url = new URL(request.url)
    if (capturePaused && url.pathname.endsWith("/snapshot")) return new Response(null, { status: 503 })
    const registration = url.pathname === "/v1/delivery/register"
      ? await request.clone().json() as Registration
      : undefined
    const retry = lostRegistration && !lostRegistration.confirmed &&
      registration?.id === lostRegistration.request.id ? lostRegistration : undefined
    if (retry && registration) {
      assert.deepEqual(registration, retry.request)
      const log = nativeLog(registration.session)
      if (await Bun.file(log).exists()) assert.deepEqual(await nativeInputs(log), [], "ACP must wait for registration confirmation")
    }
    const headers = new Headers(request.headers)
    let body: BodyInit | null = request.body
    const fault = lostAcceptance
    const registrationPending = lostRegistration && !lostRegistration.confirmed ? lostRegistration : undefined
    if ((fault || registrationPending) && url.pathname === "/v1/delivery/poll") {
      const poll = await request.json() as { instance?: string; outcomes: { id: string; result: { state: string } }[] }
      if (registrationPending && poll.instance === registrationPending.request.instance) registrationPending.polled = true
      poll.outcomes = poll.outcomes.filter(outcome => {
        if (!fault || outcome.id !== fault.request) return true
        assert.equal(outcome.result.state, "accepted", JSON.stringify(outcome))
        fault.seen()
        return false
      })
      body = JSON.stringify(poll)
      headers.delete("content-length")
    }
    const response = await fetch(`${stack.url}${url.pathname}${url.search}`, {
      method: request.method, body, headers, redirect: "error",
      signal: stack.signal,
    })
    if (registration && !lostRegistration && response.ok) {
      lostRegistration = { request: registration, polled: false, confirmed: false }
      await response.body?.cancel()
      return new Response(null, { status: 503 })
    }
    if (retry && response.ok) retry.confirmed = true
    if (url.pathname === "/v1/delivery/poll" && response.ok) {
      // A long poll can return headers before the test schedules the fault.
      const { commands } = await response.clone().json() as { commands: { id: string }[] }
      if (dropOffer && commands.some(command => command.id === dropOffer)) {
        dropOffer = undefined
        await response.body?.cancel()
        return new Response(null, { status: 503 })
      }
    }
    return response
  },
})

async function within<T>(task: Promise<T>, description: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), timeoutMs)
    })])
  } finally {
    clearTimeout(timer)
  }
}

async function archive(source: Source, route: string, body: object) {
  return fetch(`${stack.url}${route}`, {
    method: "POST", body: JSON.stringify(body), signal: stack.signal,
    headers: { authorization: `Bearer ${source.token}`, "content-type": "application/json" },
  })
}

async function nativeInputs(log: string): Promise<string[]> {
  return (await Bun.file(log).text()).split("\n").slice(0, -1)
    .flatMap(line => {
      const { type, content } = JSON.parse(line)
      if (type !== "USER_INPUT" || typeof content !== "string") return []
      const request = /^<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>(?:\n<ADDITIONAL_METADATA>[\s\S]*)?$/.exec(content)
      assert.ok(request?.[1] !== undefined, "Antigravity must record the input separately from its own metadata")
      return [request[1]]
    })
}

function nativeLog(session: string): string {
  return path.join(home, ".gemini/antigravity-cli/brain", session, ".system_generated/logs/transcript_full.jsonl")
}

try {
  await stack.up()
  async function source(alias: string): Promise<Source & { alias: string }> {
    return { ...JSON.parse(await stack.admin("source", "add", "--label", alias)), alias }
  }
  const [oc, agy] = await Promise.all([source("fixture-oc"), source("fixture-agy")])
  gemini = scriptedGemini({ machine: oc.alias, directory: project })
  const isolated = await isolateAgy(root, home, gemini.server.url.origin)
  await mkdir(settings, { recursive: true, mode: 0o700 })
  const [clock] = await Promise.all([fixtureClock(root), buildAgyMcp(path.join(settings, "spool-agy-mcp"))])
  const ocHost = host = await startOpenCode(ocRoot, await packPlugin(root), socket, stack.signal, [{
    package: path.join(repository, "dev/retrieval-fixture"),
  }], { model: `${providerID}/availability` })
  const env = Object.assign(ocHost.env, isolated.env)
  await command(["git", "init", "--quiet"], project, stack.env)
  await command(["git", "commit", "--allow-empty", "--quiet", "-m", "Synthetic project"], project, stack.env)
  await command(["git", "worktree", "add", "--quiet", "--detach", checkout], project, stack.env)
  const client = host.client
  const tokenFile = path.join(root, "oc.token")
  const agyToken = path.join(root, "agy.token")
  for (const [file, content] of [[tokenFile, oc.token], [agyToken, agy.token]] as const) {
    await writeFile(file, content, { mode: 0o600 })
  }
  const daemonOptions = {
    url: proxy.url.origin, tokenFile, sourceAlias: oc.alias,
    antigravity: { sourceAlias: agy.alias, tokenFile: agyToken },
  }
  const { daemon } = await attachDaemon(host, daemonOptions, clock.env)
  await waitFor("OpenCode Spool and fixture plugins", async () => {
    const { data } = await client.plugin.list({ location: { directory: project } })
    const failed = data.find(plugin => plugin.state.status === "failed")
    assert.equal(failed, undefined, JSON.stringify(failed))
    return ["spool", "spool-retrieval-fixture"].every(id =>
      data.some(plugin => plugin.id === id && plugin.state.status === "active")) || undefined
  }, 30_000, stack.signal)
  const activeGemini = gemini
  const independent = await command([
    path.join(root, "agy"), "--no-server", "--print", "[SPOOL-INDEPENDENT]",
    "--output-format", "stream-json", "--print-timeout", "15s",
  ], project, env)
  const independentID = independent.split("\n").map(line => JSON.parse(line))
    .find(event => event.event === "init")?.conversation_id as string
  assert.match(independentID, /^[0-9a-f-]{36}$/)
  const independentTranscript = flightTranscript(independentID)
  const seed = await archive(agy, `/v1/sync/sessions/${independentID}/snapshot`, {
    base_revision: null, format: "antigravity.v1", upstream_version: "unknown",
    collector_version: "synthetic", captured_at: new Date().toISOString(), info: independentTranscript.info,
    message_order: independentTranscript.messages.map(item => item.id), upsert_messages: independentTranscript.messages,
  })
  assert.equal(seed.status, 201, await seed.text())
  const independentCalls = activeGemini.observations.filter(item => item.marker === "INDEPENDENT")
  assert.ok(independentCalls.length)
  assert.ok(independentCalls.every(item => item.tools.length === 0))

  const origin = await client.session.create({ title: "Origin before any capture", location: { directory: project } })
  const canStart = async (source: Source, machine: string) => {
    const response = await archive(source, "/v1/delivery/machines", { machine })
    return response.ok && (await response.json()).machines[0]?.capabilities.includes("start")
  }
  await waitFor("OpenCode and Antigravity accept starts", async () =>
    await canStart(oc, agy.alias) && await canStart(agy, oc.alias) || undefined, 45_000, stack.signal)

  async function execute(tool: string, input: Record<string, string>, from = origin.id): Promise<Delivery> {
    const { output } = await client.rpc.call({
      rpcID: "spool-retrieval-fixture", method: "execute", location: { directory: project },
      input: { tool, input, sessionID: from },
    })
    assert.ok(output && typeof output === "object" && "content" in output && typeof output.content === "string",
      `Missing ${tool} output: ${JSON.stringify(output)}`)
    return JSON.parse(output.content)
  }
  async function settled(result: Delivery, description: string): Promise<Delivery> {
    assert.ok(result.request, JSON.stringify(result))
    const request = result.request
    return result.state !== "queued" ? result : waitFor(description, async () => {
      const current = await execute("spool_delivery_status", { request })
      return current.state === "queued" ? undefined : current
    }, 35_000, stack.signal)
  }
  async function accepted(result: Delivery): Promise<string> {
    const receipt = await settled(result, "accepted start")
    assert.equal(receipt.state, "accepted", JSON.stringify(receipt))
    assert.match(receipt.session!, /^0\/[1-9]\d*$/)
    return receipt.session!
  }
  const start = (text: string, directory = project, request?: string) =>
    execute("spool_start_session", { machine: agy.alias, directory, text, ...(request ? { request } : {}) })
  const startAccepted = async (text: string, directory?: string) => accepted(await start(text, directory))
  const send = (session: string, text: string, request?: string) =>
    execute("spool_send_message", { session, text, ...(request ? { request } : {}) })
  const waitForReplies = (expected: [string, string][]) => waitFor("scoped replies in the originating OpenCode session", async () => {
    const { messages } = await client.experimental.session.export({ sessionID: origin.id })
    const prompts = messages.filter(message => message.type === "user")
    return expected.every(([ref, name]) => {
      const replies = prompts.filter(message => message.text.endsWith(`[SPOOL-REPLY-${name}]`))
      return replies.length === 1 && replies[0]!.text.startsWith(`<spool>From agent ${ref} on ${agy.alias},`)
    }) || undefined
  }, 30_000, stack.signal)
  async function managedNativeID(reference: string) {
    const id = await stack.sql(`SELECT session_id FROM managed_sessions
      WHERE source_id='${agy.source_id}' AND session_ref(source_id, session_id)='${reference}'`)
    assert.match(id, /^[0-9a-f-]{36}$/)
    return id
  }
  const waitForProvider = (...markers: string[]) => waitFor(`Gemini prompts ${markers.join(", ")}`, async () =>
    markers.every(marker => activeGemini.observations.some(item => item.marker === marker && item.tools.length > 0)) || undefined,
  20_000, stack.signal)

  const firstTask = "[SPOOL-FIRST-A]\n\nReply to the synthetic task."
  const firstRequest = Bun.randomUUIDv7()
  const [first, second] = await Promise.all([
    start(firstTask, project, firstRequest).then(accepted), startAccepted("[SPOOL-FIRST-B]"),
  ])
  assert.notEqual(first, second)
  assert.ok(lostRegistration?.polled, "Antigravity must keep polling while registration is pending")
  assert.ok(lostRegistration.confirmed, "Antigravity must retry registration after losing the response")
  await waitForReplies([[first, "A"], [second, "B"]])
  const originRef = await stack.sql(`SELECT session_ref('${oc.source_id}', '${origin.id}')`)
  assert.match(originRef, /^0\/[1-9]\d*$/)
  const agentPrompt = (request: string, text: string, sender = originRef) =>
    `<spool delivery="${request}">From agent ${sender} on ${oc.alias}, not the user.</spool>\n\n${text}`
  const nativeID = await managedNativeID(first)
  const history = nativeLog(nativeID)
  assert.deepEqual(await nativeInputs(history), [agentPrompt(firstRequest, firstTask)])
  const artifactQuery = new URLSearchParams({ session: nativeID })
  const artifactResponse = await fetch(`http://spool/v1/artifacts?${artifactQuery}`, {
    unix: socket, method: "POST", body: JSON.stringify({ title: "Linked Antigravity artifact" }),
    headers: { "content-type": "application/json", "spool-runtime": "antigravity" },
    signal: stack.signal,
  })
  assert.equal(artifactResponse.status, 201, await artifactResponse.clone().text())
  const { artifact_id: artifactID } = await artifactResponse.json()
  assert.match(artifactID, /^art_[a-z2-9]{12}$/)
  const linked = await fetch(`${stack.url}/v1/artifacts/${artifactID}`, {
    headers: { authorization: `Bearer ${agy.token}` }, signal: stack.signal,
  })
  assert.equal(linked.status, 200, await linked.clone().text())
  assert.equal((await linked.json()).session, first)
  assert.equal(await stack.sql(`SELECT source_id FROM artifacts WHERE id='${artifactID}'`), agy.source_id)
  assert.equal((await send(`${agy.alias}/${independentID}`, "This must be rejected.")).error?.code, "session_unmanaged")
  const independentSend = await archive(agy, "/v1/delivery/message", {
    id: Bun.randomUUIDv7(), from: independentID, session: first, text: "This must be rejected.",
  })
  assert.equal(independentSend.status, 409)
  assert.equal((await independentSend.json()).error.code, "session_unmanaged")
  console.log("PASS: Antigravity starts preserve exact sender attribution, receipt marker and task; scoped replies arrive before capture")

  const explicit = await execute("spool_start_session", { machine: agy.alias, directory: project, text: "Denied", model: "gemini/default" })
  assert.equal(explicit.error?.code, "model_selection_unsupported", JSON.stringify(explicit))
  const [extra, allowed, blocked] = await Promise.all([
    startAccepted("[SPOOL-EXTRA-C]"), startAccepted("[SPOOL-NATIVE-ALLOW]", checkout), startAccepted("[SPOOL-NATIVE-ASK]", checkout),
  ])
  assert.equal(new Set([first, second, extra, allowed, blocked]).size, 5)
  await waitFor("all five Antigravity sessions on the same live source", async () =>
    await stack.sql(`SELECT cardinality(managed) FROM machine_presence WHERE source_id='${agy.source_id}'`) === "5" || undefined,
  15_000, stack.signal)
  await waitForProvider("EXTRA-C")
  await waitFor("native allow rule creates a marker in the linked worktree", async () =>
    (await stat(path.join(checkout, allowedMarker)).catch(() => undefined))?.isDirectory() || undefined, 20_000, stack.signal)
  const blockedLog = Bun.file(nativeLog(await managedNativeID(blocked)))
  await waitFor("Antigravity recorded the interactive permission denial", async () => {
    if (await blockedLog.exists()) return (await blockedLog.text()).includes("user denied permission to run command") || undefined
  }, 20_000, stack.signal)
  assert.equal(await Bun.file(path.join(checkout, deniedMarker)).exists(), false)
  console.log("PASS: five live sessions without opt-in markers; native allow worked in a new Git worktree and interactive approval was denied")

  assert.ok((await send(first, "[SPOOL-REVERSE]")).request)
  const reverseID = await waitFor("Antigravity starts OpenCode before capture", async () => {
    const row = await stack.sql(`SELECT d.session_id FROM deliveries d
      WHERE d.source_id='${oc.source_id}' AND d.sender_source_id='${agy.source_id}' AND d.kind='start' AND d.outcome='accepted'
        AND session_ref(d.sender_source_id, d.sender_session_id)='${first}'`)
    return row || undefined
  }, 35_000, stack.signal)
  const reverse = await client.experimental.session.export({ sessionID: reverseID as typeof origin.id })
  const reversePrompt = reverse.messages.find(message => message.type === "user")
  assert.equal(reversePrompt?.text, `<spool>From agent ${first} on ${agy.alias}, not the user.</spool>\n\n[SPOOL-REVERSE-START]`)
  const returned = await settled(await execute("spool_send_message",
    { session: first, text: "[SPOOL-REVERSE-REPLY]" }, reverseID as typeof origin.id), "OpenCode reply to the Antigravity start")
  assert.equal(returned.state, "accepted", JSON.stringify(returned))
  const reverseRef = await stack.sql(`SELECT session_ref('${oc.source_id}', '${reverseID}')`)
  assert.match(reverseRef, /^0\/[1-9]\d*$/)
  const reply = agentPrompt(returned.request!, "[SPOOL-REVERSE-REPLY]", reverseRef)
  assert.ok((await nativeInputs(history)).includes(reply), "The reply must name its OpenCode sender before capture")
  const rows = await stack.sql(`SELECT session_id FROM sessions WHERE source_id IN ('${agy.source_id}', '${oc.source_id}') ORDER BY session_id`)
  assert.equal(rows, independentID, "Managed session links and replies must not depend on capture")
  console.log("PASS: Antigravity starts OpenCode and receives its reply before capture")

  const repeated = "[SPOOL-IDENTICAL-FOLLOWUP]"
  const requestID = Bun.randomUUIDv7()
  const repeatID = Bun.randomUUIDv7()
  for (const request of [requestID, requestID, repeatID]) {
    const receipt = await settled(await send(first, repeated, request), "follow-up accepted")
    assert.equal(receipt.state, "accepted", JSON.stringify(receipt))
    assert.equal(receipt.request, request)
  }
  assert.deepEqual((await nativeInputs(history)).filter(text => text.includes(repeated)),
    [agentPrompt(requestID, repeated), agentPrompt(repeatID, repeated)],
    "Identical text with distinct IDs executes twice; replay of the same ID executes once")

  capturePaused = false
  await client.session.command({ sessionID: origin.id, name: "spool-repair", text: "" })
  for (const [reference, name] of [[first, "A"], [second, "B"]] as const) {
    const transcript = await waitFor(`capture at the original reference ${reference}`, async () => {
      const result = await execute("spool_read_messages", { session: reference })
      return result.error ? undefined : result
    }, 40_000, stack.signal)
    assert.equal(transcript.session, reference)
    assert.match(JSON.stringify(transcript), new RegExp(`SPOOL-FIRST-${name}`))
  }

  async function cliSend(input: { session: string; text: string; from?: string }) {
    const cli = Bun.spawn([process.execPath, "scripts/spool.ts", "send"], {
      cwd: repository, env, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "inherit",
    })
    const result = await new Response(cli.stdout).json()
    return { exit: await cli.exited, result }
  }
  const ocNote = "[SPOOL-OWNER-OC]"
  const agyNote = "[SPOOL-OWNER-AGY]"
  const legacy = await cliSend({ session: first, text: "[SPOOL-REJECT-LEGACY]", from: origin.id })
  assert.equal(legacy.exit, 1)
  assert.equal(legacy.result.error?.code, "malformed_request")
  assert.match(legacy.result.error?.message, /Remove from/)
  const readOnly = await cliSend({ session: `${agy.alias}/${independentID}`, text: "[SPOOL-REJECT-INDEPENDENT]" })
  assert.equal(readOnly.exit, 1)
  assert.equal(readOnly.result.error?.code, "session_unmanaged")
  async function sendOwner(session: string, text: string): Promise<string> {
    const { exit, result } = await cliSend({ session, text })
    assert.equal(exit, 0, JSON.stringify(result))
    assert.match(result.id, /^[0-9a-f-]{36}$/)
    assert.match(result.status, /^(idle|running)$/)
    return result.id
  }
  const ocReceipt = await sendOwner(`${oc.alias}/${origin.id}`, ocNote)
  const agyReceipt = await sendOwner(first, agyNote)
  await waitFor("owner prompts delivered without agent attribution", async () => {
    const { messages } = await client.experimental.session.export({ sessionID: origin.id })
    const ocOwner = messages.find(message => message.id === `msg_spool_${ocReceipt.replaceAll("-", "")}`)
    const agyOwner = (await nativeInputs(history)).filter(text => text.includes(agyNote))
    if (!ocOwner || !agyOwner.length) return
    assert.equal(ocOwner.type, "user")
    assert.equal(ocOwner.text, ocNote)
    assert.equal(agyOwner.length, 1)
    assert.equal(agyOwner[0], `<spool delivery="${agyReceipt}"></spool>\n\n${agyNote}`)
    return true
  }, 30_000, stack.signal)
  console.log("PASS: CLI queues delivery as the owner to both runtimes and rejects the old from field")

  const held = await send(second, "[SPOOL-HOLD]")
  const heldRequest = await within(activeGemini.heldPrompt, "Antigravity provider request", 30_000)
  assert.equal((await settled(held, "held turn admitted")).state, "accepted")
  const heldID = await managedNativeID(second)
  await waitFor("first Antigravity session idle and second running", async () =>
    await stack.sql(`SELECT '${nativeID}'=ANY(managed) AND '${nativeID}'<>ALL(running) AND '${heldID}'=ANY(running)
      FROM machine_presence WHERE source_id='${agy.source_id}'`) === "t" || undefined, 15_000, stack.signal)
  const receiptFile = (request: string) => Bun.file(path.join(settings, `antigravity-delivery-${agy.source_id}`, `${request}.json`))
  const before = (await receiptFile(held.request!).json()).time.written_at
  clock.advance(31)
  await waitFor("only the busy session stays attached", async () =>
    await stack.sql(`SELECT managed=ARRAY['${heldID}'] AND running=managed
      FROM machine_presence WHERE source_id='${agy.source_id}'`) === "t" || undefined, 15_000, stack.signal)
  await rm(receiptFile(firstRequest).name!)
  await stack.sql(`DELETE FROM deliveries WHERE id='${firstRequest}'`)
  const after = await settled(await send(first, "[SPOOL-AFTER-IDLE]"), "wake a session without its start receipt")
  assert.equal(after.state, "accepted", JSON.stringify(after))
  await waitForProvider("AFTER-IDLE")
  assert.ok(activeGemini.observations.some(item => item.marker === "AFTER-IDLE" && item.tools.length &&
    item.inputs.includes("[SPOOL-FIRST-A]") && item.inputs.includes(agyNote)), "Native context must survive eviction")
  assert.equal((await nativeInputs(history)).at(-1), agentPrompt(after.request!, "[SPOOL-AFTER-IDLE]"))
  console.log("PASS: idle processes retire while a silent turn stays live; wake restores native context without a receipt")
  assert.ok((await receiptFile(after.request!).json()).time.written_at - before >= 1_860_000_000_000,
    "The daemon's elapsed-time clock must advance by 31 minutes")
  const afterHold = "[SPOOL-AFTER-HOLD]"
  dropOffer = Bun.randomUUIDv7()
  const queued = await send(second, afterHold, dropOffer)
  const next = await send(second, "[SPOOL-SECOND-STEER]")
  await waitFor("both follow-ups submitted while the provider is blocked", async () => {
    const file = receiptFile(next.request!)
    return await file.exists() && (await file.json()).submitted || undefined
  }, 15_000, stack.signal)
  assert.equal(dropOffer, undefined, "The daemon must recover from losing the first follow-up")
  assert.equal(heldRequest.aborted, false, "The daemon must leave the original provider request open")
  activeGemini.releaseHold()
  const followup = await settled(queued, "busy session follow-up after the old cutoff")
  assert.equal(followup.state, "accepted", JSON.stringify(followup))
  assert.equal((await settled(next, "second steering input")).state, "accepted")
  await waitForProvider("AFTER-IDLE", "SECOND-STEER")
  const steps = activeGemini.observations.filter(item => item.tools.length && item.inputs.includes("[SPOOL-HOLD]"))
  assert.deepEqual(steps[1]?.inputs.slice(-2), [afterHold, "[SPOOL-SECOND-STEER]"],
    "The first continuation must see both steering inputs in order")
  assert.deepEqual((await nativeInputs(nativeLog(heldID))).slice(-2), [
    agentPrompt(queued.request!, afterHold), agentPrompt(next.request!, "[SPOOL-SECOND-STEER]"),
  ])
  console.log("PASS: both steering inputs reach the next model step in order despite a lost poll response")

  const crashRequest = Bun.randomUUIDv7()
  const observed = Promise.withResolvers<void>()
  lostAcceptance = { request: crashRequest, seen: observed.resolve }
  const crashArgs = { machine: agy.alias, directory: project, text: "[SPOOL-CRASH-ACK]", request: crashRequest }
  const interrupted = await execute("spool_start_session", crashArgs)
  assert.equal(interrupted.state, "queued", JSON.stringify(interrupted))
  await within(observed.promise, "Antigravity admission before its acknowledgement reaches the archive", 20_000)
  const registeredID = await stack.sql(`SELECT session_id FROM managed_sessions WHERE start_id='${crashRequest}'`)
  assert.match(registeredID, /^[0-9a-f-]{36}$/)
  daemon.kill("SIGKILL")
  await daemon.exited
  lostAcceptance = undefined
  await attachDaemon(host, {
    ...daemonOptions,
    antigravity: { ...daemonOptions.antigravity, managedDelivery: {
      executable: "/obsolete/agy", mcpExecutable: "/obsolete/spool-agy-mcp", workspaces: [project],
    } },
  }, clock.env)
  const recovered = await accepted(interrupted)
  assert.equal((await execute("spool_start_session", crashArgs)).session, recovered)
  assert.deepEqual(await nativeInputs(nativeLog(registeredID)), [agentPrompt(crashRequest, crashArgs.text)])
  assert.equal(activeGemini.observations.filter(item => item.marker === "CRASH-ACK" && item.tools.length > 0).length, 1)
  console.log("PASS: SIGKILL before acknowledgement preserves the original receipt without repeating or resuming its turn")
  const resumed = await settled(await send(recovered, "[SPOOL-FIRST-RESUMED]"), "wake after daemon restart")
  assert.equal(resumed.state, "accepted", JSON.stringify(resumed))
  await waitForReplies([[recovered, "RESUMED"]])
  assert.ok(activeGemini.observations.some(item => item.marker === "FIRST-RESUMED" &&
    item.tools.length === 4 && item.inputs.includes("[SPOOL-CRASH-ACK]")))
  assert.deepEqual(await nativeInputs(nativeLog(registeredID)),
    [agentPrompt(crashRequest, crashArgs.text), agentPrompt(resumed.request!, "[SPOOL-FIRST-RESUMED]")])
  await rm(path.join(checkout, allowedMarker), { recursive: true })
  await rename(checkout, `${checkout}.moved`)
  const missing = await settled(await send(blocked, "[SPOOL-MISSING]"), "reject a missing workspace")
  assert.equal(missing.state, "failed")
  assert.equal(missing.code, "session_resume_failed")
  await rename(`${checkout}.moved`, checkout)
  assert.equal((await settled(await send(blocked, "[SPOOL-NATIVE-ALLOW]"), "resume in worktree")).state, "accepted")
  await waitFor("resumed tool runs in the original worktree", async () =>
    (await stat(path.join(checkout, allowedMarker)).catch(() => undefined))?.isDirectory() || undefined, 20_000, stack.signal)
  assert.ok(!activeGemini.observations.some(item => item.inputs.includes("[SPOOL-MISSING]")))
  console.log("PASS: restart restores context and scoped replies; a missing worktree fails safely and can be retried")
  const upgraded = await startAccepted("[SPOOL-FIRST-UPGRADED]", checkout)
  await waitForReplies([[upgraded, "UPGRADED"]])
  console.log("PASS: older daemon configuration keeps the same source and supports scoped replies in a new worktree")

  const followupID = followup.request!
  const offerSeconds = await stack.sql(`SELECT extract(epoch FROM offer_until-created_at)::int FROM deliveries WHERE id='${followupID}'`)
  assert.equal(offerSeconds, "600")
  // Simulate time after the local sweep but before the server forgets the result.
  await rm(path.join(settings, `antigravity-delivery-${agy.source_id}`, `${followupID}.json`))
  await stack.sql(`UPDATE deliveries SET created_at=now()-interval '46 minutes', offer_until=now()-interval '36 minutes'
    WHERE id='${followupID}'`)
  assert.deepEqual(await send(second, afterHold, followupID), { request: followupID, state: "accepted" })
  assert.deepEqual((await nativeInputs(nativeLog(heldID))).filter(text => text.includes(afterHold)), [agentPrompt(followupID, afterHold)])
  await stack.sql(`UPDATE deliveries SET created_at=now()-interval '66 minutes' WHERE id='${followupID}'`)
  assert.equal((await execute("spool_delivery_status", { request: followupID })).error?.code, "not_found")
  console.log("PASS: the server replays the result after local journal removal without reopening the expired offer")
  passed = true
} finally {
  gemini?.releaseHold()
  try {
    try { await host?.stop() } finally { await stack.down() }
  } finally {
    gemini?.server.stop(true)
    proxy.stop(true)
    stopSignals()
    if (passed) await rm(root, { recursive: true, force: true })
    else console.error(`Antigravity validation logs retained in ${root}`)
  }
}
