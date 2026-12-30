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
    const firstBody = { id: Bun.randomUUIDv7(), from: localOpen, session: registered.session_ref, text: "Reply during registration retry" }
    const first = await call(opencode, `${prefix}/message`, firstBody)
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
    const [firstOffer, ...more] = (await poll({ managed: [managed], running: [managed], outcomes: [ack(agyStart.id)] })).commands
    assert.deepEqual(await agyStart.receipt, { request: agyStart.id, state: "accepted", ...registered })
    assert.deepEqual(more, [])
    assert.equal(firstOffer.id, first.request)
    assert.equal(firstOffer.replayed, false)
    assert.ok(firstOffer.expires_in_ms > 9 * 60_000 && firstOffer.expires_in_ms <= 10 * 60_000)
    const activePoll = { managed: [managed], running: [managed] }
    // Lose the first poll response. The correction must not overtake the retry.
    assert.deepEqual((await poll(activePoll)).commands, [])
    await sql(`UPDATE deliveries SET offered_at=now()-interval '6 seconds',offer_until=now()+interval '10 minutes'
      WHERE id='${first.request}'`)
    const [retryOffer, ...extra] = (await poll(activePoll)).commands
    assert.deepEqual(extra, [])
    assert.equal(retryOffer.id, first.request)
    assert.equal(retryOffer.replayed, true)
    assert.ok(retryOffer.expires_in_ms > 9 * 60_000 && retryOffer.expires_in_ms <= 10 * 60_000)
    // Once the daemon has the original, steering can proceed before the receipt.
    const steering = await poll({ ...activePoll, in_flight: [first.request] })
    assert.deepEqual(steering.commands.map((item: { id: string }) => item.id), [second.request])
    assert.equal((await call(opencode, `${prefix}/${first.request}`)).state, "queued")
    assert.deepEqual((await poll({ ...activePoll, outcomes: [ack(first.request)] })).commands, [])
    assert.equal((await call(opencode, `${prefix}/${first.request}`)).state, "accepted")
    assert.equal((await call(opencode, `${prefix}/message`, firstBody)).state, "accepted")
    await sql(`UPDATE deliveries SET offer_until=now()-interval '30 seconds' WHERE id='${second.request}'`)
    assert.equal((await call(opencode, `${prefix}/${second.request}`)).state, "queued")
    await poll({ managed: [managed], outcomes: [ack(second.request)] })
    assert.equal((await call(opencode, `${prefix}/${second.request}`)).state, "accepted")
    await sql(`UPDATE deliveries SET created_at=now()-interval '66 minutes' WHERE id='${first.request}'`)
    await call(opencode, `${prefix}/${first.request}`, undefined, 404)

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

    const existingSessions = Array.from({ length: 100 }, () => crypto.randomUUID())
    const provisioned = existingSessions.map(session => ({ session, id: crypto.randomUUID() }))
    await sql(`INSERT INTO managed_sessions(source_id, session_id, start_id, instance)
      SELECT '${antigravity.source_id}', fixture.session, fixture.id, '${instance}'
      FROM jsonb_to_recordset('${JSON.stringify(provisioned)}') AS fixture(session text, id uuid)`)
    await poll({ managed: existingSessions, running: existingSessions })

    const additionalStart = start(opencode, antigravity.source_id, localOpen)
    assert.equal((await nextAgyCommand(existingSessions)).id, additionalStart.id)
    const additional = crypto.randomUUID()
    const largeRegistration = { id: additionalStart.id, session: additional, instance }
    const additionalAddress = await call(antigravity, `${prefix}/register`, largeRegistration)
    assert.deepEqual(await call(antigravity, `${prefix}/register`, largeRegistration), additionalAddress)
    await capture(additional)
    assert.equal(await readStatus(additionalAddress.session_ref), "idle")

    const liveSessions = [...existingSessions, additional]
    const pending = existingSessions.map(session => ({ session, id: crypto.randomUUID() }))
    await sql(`INSERT INTO deliveries(id, source_id, session_id, text, offered_protocol, offered_instance)
      SELECT fixture.id, '${antigravity.source_id}', fixture.session, 'Fixture outcome', 2, '${instance}'
      FROM jsonb_to_recordset('${JSON.stringify(pending)}') AS fixture(session text, id uuid)`)
    const outcomes = [...pending.map(item => ack(item.id)), ack(additionalStart.id)]
    assert.deepEqual((await poll({ managed: liveSessions, running: liveSessions,
      outcomes })).commands, [])
    assert.equal((await additionalStart.receipt).state, "accepted")
    assert.equal(await sql(`SELECT count(*) FROM deliveries
      WHERE source_id='${antigravity.source_id}' AND offered_instance='${instance}'
        AND id IN (${pending.map(item => `'${item.id}'`).join(",")})
        AND outcome='accepted' AND text IS NULL`), String(pending.length))
    assert.equal(await readStatus(additionalAddress.session_ref), "running")
    assert.equal((await poll({ managed: liveSessions, running: [...liveSessions, independent] }, 400)).error.code, "malformed_request")
    assert.equal((await poll({ managed: [...liveSessions, additional] }, 400)).error.code, "malformed_request")
    assert.equal((await poll({ managed: [...liveSessions, independent] }, 409)).error.code, "presence_conflict")
    assert.equal(await readStatus(additionalAddress.session_ref), "running")
    const replyToBusy = await send(opencode, localOpen, additionalAddress.session_ref, "Steer the running session")
    const active = await poll({ managed: liveSessions, running: liveSessions })
    assert.deepEqual(active.commands.map((item: { id: string }) => item.id), [replyToBusy.request])
    await poll({ managed: liveSessions, running: liveSessions, outcomes: [ack(replyToBusy.request)] })
    assert.equal((await call(opencode, `${prefix}/${replyToBusy.request}`)).state, "accepted")
    for (const body of [{ ...openPoll, running: liveSessions }, { ...openPoll, outcomes }]) {
      assert.equal((await call(opencode, `${prefix}/poll`, body, 400)).error.code, "malformed_request")
    }

    await poll({ managed: liveSessions, running: [additional] })
    const lost = await send(opencode, localOpen, additionalAddress.session_ref, "Expire an undelivered message")
    await sql(`UPDATE deliveries SET offer_until=now()-interval '1 second' WHERE id='${lost.request}'`)
    assert.deepEqual((await poll({ managed: liveSessions })).commands, [])
    assert.equal((await call(opencode, `${prefix}/${lost.request}`)).state, "expired")

    const replacement = crypto.randomUUID()
    assert.equal((await poll({ instance: replacement, managed: [managed] }, 409)).error.code, "presence_conflict")
    await poll({ instance: replacement, starts_enabled: false })
    assert.equal((await poll({}, 409)).error.code, "presence_conflict")
    assert.equal((await call(antigravity, `${prefix}/register`, registration, 409)).error.code, "registration_unavailable")
    assert.equal(await readStatus(registered.session_ref), "offline")
    assert.equal((await send(opencode, localOpen, registered.session_ref, "Never delivered", 409)).error.code, "session_offline")
    assert.equal((await send(antigravity, managed, command.from.ref, "Never sent", 409)).error.code, "session_offline")
    assert.equal(await readStatus(independentAddress), "unmanaged")

    // Cold routing outlives the original receipt. Sending as the session still
    // requires attachment by the daemon that received the follow-up.
    await sql(`DELETE FROM deliveries WHERE id='${agyStart.id}'`)
    const awake = { instance: replacement, can_resume: true }
    await poll(awake)
    assert.equal(await readStatus(registered.session_ref), "idle")
    assert.equal(await readStatus(independentAddress), "unmanaged")
    assert.equal((await send(opencode, localOpen, interrupted.session_ref, "Failed start", 409)).error.code, "session_offline")
    assert.equal((await send(antigravity, managed, command.from.ref, "Still sleeping", 409)).error.code, "session_offline")
    const wake = await send(opencode, localOpen, registered.session_ref, "Wake")
    assert.equal((await poll(awake)).commands[0].id, wake.request)
    const attach = { instance: replacement, id: wake.request, session: managed }
    await call(antigravity, `${prefix}/register`, { ...attach, session: additional }, 409)
    await call(antigravity, `${prefix}/register`, { ...attach, instance }, 409)
    assert.deepEqual(await call(antigravity, `${prefix}/register`, attach), registered)
    assert.deepEqual(await call(antigravity, `${prefix}/register`, attach), registered)
    await poll({ ...awake, managed: [managed], running: [managed], outcomes: [ack(wake.request)] })
    assert.equal(await readStatus(registered.session_ref), "running")
    await poll(awake)
    assert.equal(await readStatus(registered.session_ref), "idle")
  } finally {
    end.abort()
  }
}
