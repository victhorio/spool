import assert from "node:assert/strict"
import { mkdir, symlink, unlink } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { isSessionNotFoundError, type JsonValue, type ModelRef, type SessionTransferData } from "@opencode/client"
import { remoteStartMarker } from "../../plugin/src/remote-starts"
import { waitFor } from "../command"
import { location, type Host } from "./conversations"
import { providerID, remoteModel, remoteModelID, remoteModelRef } from "./models"
import type { RetrievalRuntime } from "./runtime"

type Execute = <T>(host: Host, name: string, input: Record<string, JsonValue>) => Promise<T>
type Machine = { machine: string; online: boolean; capabilities: string[] }
export type DeliveryResult = { request: string; state: string; session?: string; url?: string; code?: string }
type Failure = { error: { code: string; candidates?: unknown } }
type WireCommand = { id: string; session: string; kind: string }

function assertAssistantModel(transcript: SessionTransferData, model: ModelRef) {
  const assistants = transcript.messages.filter((message) => message.type === "assistant")
  assert.ok(assistants.some((message) => message.finish === "stop"), JSON.stringify(assistants))
  for (const assistant of assistants) assert.deepEqual(assistant.model, model)
}

export class DeliveryFixture {
  private holdSnapshots = false
  private readonly lifetime = new AbortController()
  private readonly blocked = new Set<string>()
  private readonly lost = new Set<string>()
  private beforeCommands?: (commands: WireCommand[]) => Promise<void>
  private readonly proxy

  constructor(root: string, private readonly runtime: RetrievalRuntime) {
    const signal = AbortSignal.any([runtime.signal, this.lifetime.signal])
    this.proxy = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 60,
      fetch: async (request) => {
        const url = new URL(request.url)
        if (this.holdSnapshots && /\/sessions\/ses_spool_[a-f0-9]+\/snapshot$/.test(url.pathname)) {
          return new Response("fixture holding capture", { status: 503 })
        }
        let body = request.method === "GET" ? undefined : await request.text()
        if (url.pathname === "/v1/delivery/poll" && body) {
          const poll = JSON.parse(body) as { outcomes: { id: string }[] }
          const blocked = poll.outcomes.filter(({ id }) => this.blocked.has(id))
          if (blocked.length) {
            for (const { id } of blocked) this.lost.add(id)
            poll.outcomes = poll.outcomes.filter(({ id }) => !this.blocked.has(id))
            body = JSON.stringify(poll)
            await delay(150, undefined, { signal })
          }
        }
        const headers = new Headers(request.headers)
        headers.delete("content-length")
        const response = await fetch(`${runtime.url}${url.pathname}${url.search}`, {
          method: request.method, headers, body, signal,
        })
        if (!this.beforeCommands || url.pathname !== "/v1/delivery/poll" || !response.ok) return response
        const payload = await response.json() as { commands: WireCommand[] }
        await this.beforeCommands(payload.commands)
        return Response.json(payload)
      },
      error: (error) => {
        if (!signal.aborted) console.error(`Synthetic delivery proxy failed in ${root}`, error)
        return new Response("fixture proxy error", { status: 502 })
      },
    })
  }

  get url(): string { return this.proxy.url.origin }
  stop() {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.proxy.stop(true)
  }

  async enable(host: Host) {
    const home = path.join(host.root, "home")
    const marker = remoteStartMarker(home)
    await mkdir(path.dirname(marker), { recursive: true })
    await Bun.write(marker, "")
  }

  async verify(input: {
    first: Host; second: Host; execute: Execute; primary: string; secondary: string
    runAgent: () => Promise<{ text: string }>; restart: () => Promise<Host>; pass: (name: string) => void
  }) {
    const { first, second, execute, primary, secondary, runAgent, restart, pass } = input
    const home = path.join(second.root, "home")
    const checkout = location(second, "project-b").directory
    await symlink(checkout, path.join(home, "checkout-link"))
    const call = <T>(name: string, values: Record<string, JsonValue>) => execute<T>(first, `spool_${name}`, values)
    const status = (request: string) => call<DeliveryResult>("delivery_status", { request })
    const start = (values: Record<string, JsonValue>) => call<DeliveryResult>("start_session", values)
    const discover = () => waitFor("destination advertises remote starts", async () => {
      const found = await call<{ machines: Machine[] }>("list_machines", { machine: secondary })
      if (found.machines?.[0]?.capabilities.includes("start_with_model")) return found.machines
      await delay(900, undefined, { signal: this.runtime.signal })
    }, 35_000, this.runtime.signal)
    const list = await discover()
    assert.equal(list.length, 1)
    assert.deepEqual(list[0], {
      machine: secondary, online: true, capabilities: ["message", "start", "start_with_model"],
    })
    assert.ok(!JSON.stringify(list).includes(second.root))
    const firstListed = await execute<{ machines: Machine[] }>(second, "spool_list_machines", { machine: primary })
    assert.deepEqual(firstListed.machines[0]?.capabilities, ["message"])
    const disabled = await execute<Failure>(second, "spool_start_session", { machine: primary, text: "Never deliver." })
    assert.equal(disabled.error.code, "start_disabled")
    const noMachine = await call<Failure>("start_session", { text: "Never deliver." })
    assert.equal(noMachine.error.code, "malformed_request")
    const unknownMachine = await call<Failure>("start_session", { machine: "missing-machine", text: "Never deliver." })
    assert.equal(unknownMachine.error.code, "machine_not_found")
    const relative = await call<Failure>("start_session", { machine: secondary, directory: "./project-b", text: "Never deliver." })
    assert.equal(relative.error.code, "malformed_request")
    for (const model of ["unqualified", "provider//model", "provider/model#", "provider/model#one#two", "provider/ model", null]) {
      const invalid = await call<Failure>("start_session", { machine: secondary, directory: checkout, model, text: "Never deliver." })
      assert.equal(invalid.error.code, "malformed_request")
    }
    const staleRequest = Bun.randomUUIDv7("hex", Date.now() - 61 * 60_000)
    const expired = await call<Failure>("start_session", { machine: secondary, directory: checkout, request: staleRequest, text: "Never deliver." })
    assert.equal(expired.error.code, "request_expired")
    pass("machine discovery exposes start capabilities; invalid models and directories and disabled or unknown hosts are rejected")

    this.holdSnapshots = true
    const { text } = await runAgent()
    const { started, sent } = JSON.parse(text) as { started: DeliveryResult; sent: DeliveryResult }
    assert.equal(started.state, "accepted")
    assert.match(started.session!, new RegExp(`^${secondary}/ses_spool_[a-f0-9]{32}$`))
    assert.equal(started.url, `${this.runtime.url}/sessions/${started.session}`)
    assert.equal(await this.runtime.sql(`SELECT text IS NULL AND directory IS NULL AND model IS NULL FROM deliveries WHERE id='${started.request}'`), "t")
    const foreignStatus = await execute<Failure>(second, "spool_delivery_status", { request: started.request })
    assert.equal(foreignStatus.error.code, "not_found")
    const id = started.session!.split("/")[1]!
    assert.equal(await this.runtime.sql(`SELECT count(*) FROM sessions WHERE session_id='${id}'`), "0", "follow-up must work before archive capture")
    await waitFor("immediate follow-up acknowledged", async () => (await status(sent.request)).state === "accepted" ? true : undefined, 30_000, this.runtime.signal)
    await second.client.experimental.session.wait({ sessionID: id })
    const transcript = await second.client.experimental.session.export({ sessionID: id })
    assert.equal(transcript.info.location.directory, checkout)
    assert.equal(transcript.info.parentID, undefined)
    assert.ok(!transcript.info.permissions?.length)
    assert.deepEqual(transcript.messages.filter((message) => message.type === "user").map((message) => message.text.split("\n\n").at(-1)), [
      "Perform the synthetic remote delivery task.", "Continue the synthetic task with this follow-up.",
    ])
    assertAssistantModel(transcript, remoteModel)
    this.holdSnapshots = false
    pass("a scripted General agent starts a checkout-specific nested model and variant via a ~/path symlink and follows up before capture")

    const defaultStart = await start({ machine: secondary, text: "Synthetic task in the destination home." })
    assert.equal(defaultStart.state, "accepted")
    const defaultSession = defaultStart.session!.split("/")[1]!
    await second.client.experimental.session.wait({ sessionID: defaultSession })
    const defaultTranscript = await second.client.experimental.session.export({ sessionID: defaultSession })
    assert.equal(defaultTranscript.info.location.directory, home)
    assertAssistantModel(defaultTranscript, { providerID, id: "availability" })
    for (const model of [`${providerID}/${remoteModelID}`, `${providerID}/${remoteModelID}#default`]) {
      const base = await start({ machine: secondary, directory: checkout, model, text: "Synthetic task with the model's default settings." })
      assert.equal(base.state, "accepted")
      const sessionID = base.session!.split("/")[1]!
      await second.client.experimental.session.wait({ sessionID })
      assertAssistantModel(await second.client.experimental.session.export({ sessionID }), {
        providerID, id: remoteModelID, variant: "default",
      })
    }
    for (const [directory, model] of [
      [checkout, `absent-provider/${remoteModelID}`],
      [checkout, `${providerID}/no-such-model#default`],
      [checkout, `${providerID}/${remoteModelID}#no-such-variant`],
      [location(second).directory, remoteModelRef],
    ] as const) {
      const unavailable = await start({ machine: secondary, directory, model, text: "Never use a fallback model." })
      assert.deepEqual(unavailable, { request: unavailable.request, state: "failed", code: "model_unavailable" })
      await assert.rejects(second.client.session.get({ sessionID: `ses_spool_${unavailable.request.replaceAll("-", "")}` }), isSessionNotFoundError)
    }
    pass("omitted model uses the destination default; omitted variant and #default use the selected model's default; unavailable selections create no session")
    for (const directory of [path.join(home, "no-such-directory"), path.join(checkout, "fixture.txt")]) {
      const invalid = await start({ machine: secondary, directory, text: "Never deliver to a missing directory or file." })
      assert.deepEqual(invalid, { request: invalid.request, state: "failed", code: "directory_unavailable" })
      assert.equal((await second.client.session.list()).data.some((session) => session.id === `ses_spool_${invalid.request.replaceAll("-", "")}`), false)
    }
    const marker = remoteStartMarker(home)
    this.beforeCommands = async (commands) => {
      if (!commands.some((command) => command.kind === "start")) return
      this.beforeCommands = undefined
      await unlink(marker)
    }
    try {
      const revoked = await start({ machine: secondary, directory: checkout, text: "Never run after consent changes." })
      assert.deepEqual(revoked, { request: revoked.request, state: "failed", code: "start_disabled" })
      assert.equal((await second.client.session.list()).data.some((session) => session.id === `ses_spool_${revoked.request.replaceAll("-", "")}`), false)
      const revokedMachine = await call<{ machines: Machine[] }>("list_machines", { machine: secondary })
      assert.deepEqual(revokedMachine.machines[0]?.capabilities, ["message"])
    } finally {
      this.beforeCommands = undefined
      await this.enable(second)
    }
    await discover()
    pass("destination home is the default directory; missing directories, files and consent revoked after queueing never reach OpenCode")

    const startRequest = Bun.randomUUIDv7()
    const messageRequest = Bun.randomUUIDv7()
    const replayArgs = { machine: secondary, directory: checkout, model: remoteModelRef, request: startRequest, text: "Synthetic task with a lost acknowledgement." }
    const messageArgs = { session: started.session!, request: messageRequest, text: "Synthetic message with a lost acknowledgement." }
    for (const request of [startRequest, messageRequest]) this.blocked.add(request)
    const starting = start(replayArgs)
    const messaging = call<DeliveryResult>("send_message", messageArgs)
    const replaySession = `ses_spool_${startRequest.replaceAll("-", "")}`
    await waitFor("OpenCode accepted both prompts, but archive never received their outcomes", async () =>
      this.lost.has(startRequest) && this.lost.has(messageRequest) ? true : undefined, 30_000, this.runtime.signal)
    assert.equal((await status(startRequest)).state, "queued")
    assert.equal((await status(messageRequest)).state, "queued")
    await Promise.all([replaySession, id].map((sessionID) => second.client.experimental.session.wait({ sessionID })))
    assertAssistantModel(await second.client.experimental.session.export({ sessionID: replaySession }), remoteModel)
    await second.client.session.switchModel({ sessionID: replaySession, model: { providerID, id: "availability" } })
    const restarted = await restart()
    this.blocked.clear()
    const results = await Promise.all([starting, messaging])
    assert.ok(results.every((result) => ["queued", "accepted"].includes(result.state)), JSON.stringify(results))
    for (const request of [startRequest, messageRequest]) {
      await waitFor("durable accepted delivery after restart", async () => (await status(request)).state === "accepted" ? true : undefined, 30_000, this.runtime.signal)
    }
    assert.deepEqual(await start(replayArgs), await status(startRequest))
    assert.deepEqual(await call<DeliveryResult>("send_message", messageArgs), await status(messageRequest))
    assert.equal((await call<Failure>("start_session", { ...replayArgs, text: "Different task" })).error.code, "request_conflict")
    assert.equal((await call<Failure>("start_session", { ...replayArgs, model: `${providerID}/${remoteModelID}` })).error.code, "request_conflict")
    for (const [session, request] of [[replaySession, startRequest], [id, messageRequest]] as const) {
      await restarted.client.experimental.session.wait({ sessionID: session })
      const after = await restarted.client.experimental.session.export({ sessionID: session })
      assert.equal(after.messages.filter((message) => message.type === "user" && message.id === `msg_spool_${request.replaceAll("-", "")}`).length, 1)
      const expected = session === replaySession ? replayArgs.text : messageArgs.text
      assert.equal(after.messages.filter((message) => message.type === "user" && message.text.endsWith(expected)).length, 1)
      assertAssistantModel(after, remoteModel)
    }
    assert.equal((await restarted.client.session.list()).data.filter((session) => session.id === replaySession).length, 1)
    assert.equal((await restarted.client.session.get({ sessionID: replaySession })).model?.id, "availability")
    await waitFor("destination catalog loaded without the old model", async () => {
      const { data } = await restarted.client.model.list({ location: { directory: checkout }, types: ["chat"] })
      if (!data.some((model) => model.providerID === providerID && model.id === "availability")) return
      assert.ok(!data.some((model) => model.providerID === providerID && model.id === remoteModelID))
      return true
    }, 10_000, this.runtime.signal)
    pass("host restart reconciles lost acknowledgements without duplicating prompts after the start's model was switched and removed from the destination catalog")
    return [id, replaySession]
  }

  async verifyOlderClients({ first, execute, source, session }: { first: Host; execute: Execute; source: { token: string; source_id: string }; session: string }) {
    const poll = (delivered: string[], signal?: AbortSignal) => fetch(`${this.runtime.url}/v1/poll`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${source.token}` },
      body: JSON.stringify({ running: [], delivered }), signal: signal ?? this.runtime.signal,
    })
    const legacy = poll([])
    await waitFor("legacy plugin announces presence", async () => await this.runtime.sql(
      `SELECT protocol FROM machine_presence WHERE source_id='${source.source_id}'`,
    ) === "1" ? true : undefined, 30_000, this.runtime.signal)
    const listed = await execute<{ machines: Machine[] }>(first, "spool_list_machines", { machine: source.source_id })
    assert.deepEqual(listed.machines, [{ machine: source.source_id, online: true, capabilities: ["message"] }])
    const unsupported = await execute<Failure>(first, "spool_start_session", { machine: source.source_id, text: "Never deliver." })
    assert.equal(unsupported.error.code, "start_unsupported")
    const sent = await execute<DeliveryResult>(first, "spool_send_message", { session: `${source.source_id}/${session}`, text: "Legacy prompt." })
    assert.equal(sent.state, "queued")
    const response = await legacy
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      messages: [{ id: sent.request, session, text: "Legacy prompt.", from: { session: "ses_retrieval_shared", source: "work-m5" } }],
    })
    const abort = new AbortController()
    const ack = poll([sent.request], abort.signal).catch(() => undefined)
    try {
      await waitFor("legacy acknowledgement", async () =>
        (await execute<DeliveryResult>(first, "spool_delivery_status", { request: sent.request })).state === "legacy_acknowledged" ? true : undefined,
      10_000, this.runtime.signal)
      assert.equal(await this.runtime.sql(`SELECT text IS NULL FROM deliveries WHERE id='${sent.request}'`), "t")
    } finally {
      abort.abort()
      await ack
    }

    const stopTyped = new AbortController()
    const typed = fetch(`${this.runtime.url}/v1/delivery/poll`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${source.token}` },
      body: JSON.stringify({ running: [], starts_enabled: true, outcomes: [] }),
      signal: AbortSignal.any([stopTyped.signal, this.runtime.signal]),
    }).catch(() => undefined)
    try {
      const listing = await waitFor("earlier typed plugin advertises starts without model selection", async () => {
        const result = await execute<{ machines: Machine[] }>(first, "spool_list_machines", { machine: source.source_id })
        return result.machines[0]?.capabilities.includes("start") ? result.machines : undefined
      }, 10_000, this.runtime.signal)
      assert.deepEqual(listing, [{ machine: source.source_id, online: true, capabilities: ["message", "start"] }])
      const rejected = await execute<Failure>(first, "spool_start_session", {
        machine: source.source_id, model: remoteModelRef, text: "Never use a fallback model.",
      })
      assert.equal(rejected.error.code, "model_selection_unsupported")
    } finally {
      stopTyped.abort()
      await typed
    }
  }
}
