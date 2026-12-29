import assert from "node:assert/strict"
import { testArchive } from "./archive"
import { waitFor } from "./command"
import type { Source } from "./stack"

export async function validateManagedDelivery(
  origin: string,
  opencode: Source,
  antigravity: Source,
  signal: AbortSignal,
  sql: (statement: string) => Promise<unknown>,
  readStatus: (reference: string) => Promise<string>,
) {
  const end = new AbortController()
  const requestSignal = AbortSignal.any([signal, end.signal])
  const call = async (source: Source, route: string, body?: object, status = 200) => {
    const response = await testArchive(origin, source.token).fetch(route, {
      method: body ? "POST" : "GET", headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body), signal: requestSignal,
    })
    assert.equal(response.status, status, `${route}: ${await response.clone().text()}`)
    return response.json()
  }
  const prefix = "/v1/delivery"
  const openPoll = { running: [], starts_enabled: true, model_selection: true, outcomes: [] }
  const instance = crypto.randomUUID()
  const agyPoll = { ...openPoll, runtime: "antigravity", instance, model_selection: false, managed: [], wait_ms: 0 }
  const poll = (overrides: object = {}, status = 200) => call(antigravity, `${prefix}/poll`, { ...agyPoll, ...overrides }, status)
  const start = (source: Source, machine: string, from: string) => {
    const id = Bun.randomUUIDv7()
    const receipt = call(source, `${prefix}/start`, { id, machine, from, text: "Start a fixture" })
    void receipt.catch(() => {})
    return { id, receipt }
  }
  const send = (source: Source, from: string, session: string, text: string, status = 200) => call(
    source, `${prefix}/message`, { id: Bun.randomUUIDv7(), from, session, text }, status,
  )
  const ack = (id: string) => ({ id, result: { state: "accepted" } })
  const capture = (session: string) => call(antigravity, `/v1/sync/sessions/${session}/snapshot`, {
    base_revision: null, format: "antigravity.v1", upstream_version: "synthetic", collector_version: "synthetic",
    captured_at: "2024-01-01T10:00:00Z", info: { id: session, title: "Managed delivery fixture" },
    message_order: ["a"], upsert_messages: [{ id: "a", type: "user", text: "Managed delivery fixture" }],
  }, 201)
  const nextAgyCommand = (managed: string[]) => waitFor("Antigravity delivery offer", async () =>
    (await poll({ managed })).commands[0], 5_000, requestSignal)
  const longPollOpenCode = (outcomes: object[] = []) => {
    const reply = call(opencode, `${prefix}/poll`, { ...openPoll, outcomes })
    void reply.catch(() => {})
    return reply
  }
  try {
    await poll()
    const openReply = longPollOpenCode()
    await waitFor("OpenCode fixture heartbeat", async () => {
      const result = await call(antigravity, `${prefix}/machines`, { machine: opencode.source_id })
      return result.machines[0]?.online || undefined
    }, 5_000, requestSignal)

    const localOpen = `ses_fixture_${Bun.randomUUIDv7()}`
    const managed = crypto.randomUUID()
    const independent = crypto.randomUUID()
    await capture(independent)
    const independentAddress = `${antigravity.source_id}/${independent}`
    assert.equal(await readStatus(independentAddress), "unmanaged")
    assert.equal((await poll({ managed: [independent] }, 409)).error.code, "presence_conflict")
    const outboundStart = await call(antigravity, `${prefix}/start`, {
      id: Bun.randomUUIDv7(), machine: opencode.source_id, from: independent, text: "Never started",
    }, 409)
    assert.equal(outboundStart.error.code, "session_unmanaged")

    const agyStart = start(opencode, antigravity.source_id, localOpen)
    const command = await nextAgyCommand([])
    assert.equal(command.id, agyStart.id)
    assert.equal(command.session, "")
    assert.equal(command.from.session, localOpen)
    assert.match(command.from.ref, /^0\/[1-9]\d*$/)
    assert.equal((await send(opencode, localOpen, independentAddress, "Never delivered", 409)).error.code, "session_unmanaged")
    assert.equal((await send(antigravity, independent, command.from.ref, "Never sent", 409)).error.code, "session_unmanaged")
    assert.equal((await poll({ outcomes: [ack(agyStart.id)] }, 409)).error.code, "registration_required")

    const registration = { id: agyStart.id, session: managed, instance }
    assert.equal((await call(opencode, `${prefix}/register`, registration, 409)).error.code, "registration_unavailable")
    const [registered, retried] = await Promise.all([
      call(antigravity, `${prefix}/register`, registration),
      call(antigravity, `${prefix}/register`, registration),
    ])
    assert.deepEqual(registered, retried)
    assert.match(registered.session_ref, /^0\/[1-9]\d*$/)
    assert.equal((await call(antigravity, `${prefix}/register`, { ...registration, session: independent }, 409)).error.code,
      "registration_conflict")
    const first = await send(opencode, localOpen, registered.session_ref, "Reply during registration retry")
    const duringRetry = (await poll()).commands
    assert(duringRetry.every((item: { id: string }) => item.id === agyStart.id))
    assert.equal((await call(opencode, `${prefix}/${first.request}`)).state, "queued")
    assert.deepEqual(await call(antigravity, `${prefix}/register`, registration), registered)
    assert.deepEqual(await call(opencode, `${prefix}/${agyStart.id}`), { request: agyStart.id, state: "queued" })

    // Neither endpoint has captured this conversation, and the first start still has no acceptance.
    await send(antigravity, managed, command.from.ref, "Immediate Antigravity reply")
    const received = (await openReply).commands[0]
    assert.equal(received.session, localOpen)
    assert.equal(received.from.ref, registered.session_ref)
    const second = await send(opencode, localOpen, received.from.ref, "Second OpenCode reply")
    assert.deepEqual((await poll({ managed: [managed], running: [managed], outcomes: [ack(agyStart.id)] })).commands, [])
    assert.deepEqual(await agyStart.receipt, { request: agyStart.id, state: "accepted", ...registered })
    // A reply queued at the start of an active turn can still be offered after the turn.
    await sql(`UPDATE deliveries SET created_at=created_at-interval '31 minutes', offer_until=offer_until-interval '31 minutes'
      WHERE id IN ('${first.request}','${second.request}')`)
    assert.deepEqual((await poll({ managed: [managed], running: [managed] })).commands, [])
    assert.equal((await call(opencode, `${prefix}/${first.request}`)).state, "queued")
    assert.deepEqual((await poll({ managed: [managed] })).commands.map((item: { id: string }) => item.id), [first.request])
    assert.deepEqual((await poll({ managed: [managed] })).commands, [])
    assert.deepEqual((await poll({ managed: [managed], outcomes: [ack(first.request)] })).commands
      .map((item: { id: string }) => item.id), [second.request])
    await sql(`UPDATE deliveries SET offer_until=now()-interval '30 seconds' WHERE id='${second.request}'`)
    assert.equal((await call(opencode, `${prefix}/${second.request}`)).state, "queued")
    await poll({ managed: [managed], outcomes: [ack(second.request)] })
    assert.equal((await call(opencode, `${prefix}/${second.request}`)).state, "accepted")

    const ownerRoute = `${prefix}/owner`
    const ownerBody = { session: command.from.ref, text: "Owner to OpenCode" }
    const unauthorized = await fetch(origin + ownerRoute, {
      method: "POST", body: JSON.stringify(ownerBody), headers: { "content-type": "application/json" }, signal: requestSignal,
    })
    assert.equal(unauthorized.status, 401)
    await unauthorized.body?.cancel()
    assert.equal((await call(opencode, ownerRoute, { ...ownerBody, from: localOpen }, 400)).error.code, "malformed_request")
    assert.equal((await call(opencode, `${prefix}/message`, { ...ownerBody, id: Bun.randomUUIDv7() }, 400)).error.code,
      "malformed_request")
    const ownerOpenPoll = longPollOpenCode([ack(received.id)])
    const ownerOpen = await call(opencode, ownerRoute, ownerBody)
    assert.deepEqual(Object.keys(ownerOpen).sort(), ["id", "status"])
    assert.equal(ownerOpen.status, "idle")
    const ownerOpenCommand = (await ownerOpenPoll).commands[0]
    assert.equal(ownerOpenCommand.id, ownerOpen.id)
    assert.equal(ownerOpenCommand.session, localOpen)
    assert.equal(ownerOpenCommand.text, ownerBody.text)
    assert.equal(ownerOpenCommand.from, null)
    const ownerAgy = await call(opencode, ownerRoute, { session: registered.session_ref, text: "Owner to Antigravity" })
    const ownerAgyCommand = await nextAgyCommand([managed])
    assert.equal(ownerAgy.status, "idle")
    assert.equal(ownerAgyCommand.id, ownerAgy.id)
    assert.equal(ownerAgyCommand.text, "Owner to Antigravity")
    assert.equal(ownerAgyCommand.from, null)
    await poll({ managed: [managed], outcomes: [ack(ownerAgy.id)] })

    const openOffer = longPollOpenCode([ack(ownerOpen.id)])
    const openStart = start(antigravity, opencode.source_id, managed)
    const openCommand = (await openOffer).commands[0]
    assert.equal(openCommand.id, openStart.id)
    assert.equal(openCommand.from.ref, registered.session_ref)
    await send(opencode, openCommand.session, openCommand.from.ref, "Reply from uncaptured OpenCode start")
    const reverseReply = await nextAgyCommand([managed])
    assert.equal(reverseReply.from.session, openCommand.session)
    const resolvedOpenRef = reverseReply.from.ref
    const followOpen = await send(antigravity, managed, resolvedOpenRef, "Follow up before OpenCode accepts")
    const followOpenCommand = (await longPollOpenCode()).commands.find((item: { id: string }) => item.id === followOpen.request)
    assert(followOpenCommand)
    assert.equal(followOpenCommand.session, openCommand.session)
    assert.equal(followOpenCommand.from.ref, registered.session_ref)
    longPollOpenCode([ack(openStart.id), ack(followOpenCommand.id)])
    assert.equal((await openStart.receipt).session_ref, resolvedOpenRef)
    await poll({ managed: [managed], outcomes: [ack(reverseReply.id)] })

    const interruptedStart = start(opencode, antigravity.source_id, localOpen)
    assert.equal((await nextAgyCommand([managed])).id, interruptedStart.id)
    const interrupted = await call(antigravity, `${prefix}/register`, {
      id: interruptedStart.id, session: crypto.randomUUID(), instance,
    })
    const waiting = await send(opencode, localOpen, interrupted.session_ref, "Follow up on an interrupted start")
    await poll({ managed: [managed], outcomes: [{ id: interruptedStart.id, result: { state: "failed", code: "antigravity_rejected" } }] })
    assert.equal((await interruptedStart.receipt).state, "failed")
    assert.equal((await call(opencode, `${prefix}/${waiting.request}`)).code, "session_offline")

    await capture(managed)
    assert.equal(await readStatus(registered.session_ref), "idle")
    await poll({ managed: [managed], running: [managed] })
    assert.equal(await readStatus(registered.session_ref), "running")
    const undelivered = await send(opencode, localOpen, registered.session_ref, "Withdraw before offer")
    await poll()
    assert.deepEqual(await call(opencode, `${prefix}/${undelivered.request}`), {
      request: undelivered.request, state: "failed", code: "session_offline",
    })
    const replacement = crypto.randomUUID()
    assert.equal((await poll({ instance: replacement, managed: [managed] }, 409)).error.code, "presence_conflict")
    await poll({ instance: replacement, starts_enabled: false })
    assert.equal((await poll({}, 409)).error.code, "presence_conflict")
    assert.equal((await call(antigravity, `${prefix}/register`, registration, 409)).error.code, "registration_unavailable")
    assert.equal(await readStatus(registered.session_ref), "offline")
    assert.equal((await send(opencode, localOpen, registered.session_ref, "Never delivered", 409)).error.code, "session_offline")
    assert.equal((await send(antigravity, managed, command.from.ref, "Never sent", 409)).error.code, "session_offline")
    assert.equal(await readStatus(independentAddress), "unmanaged")
  } finally {
    end.abort()
  }
}
