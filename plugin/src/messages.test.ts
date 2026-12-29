import { expect, test } from "bun:test"
import { messageTools } from "./messages"

test("delivery receipts present compact addresses with machine context and accept legacy receipts", async () => {
  const request = Bun.randomUUIDv7()
  const session = "work-m5/ses_target"
  const url = "https://spool.example"
  const context = { sessionID: "ses_sender" }
  const start = messageTools().find(tool => tool.name === "start_session")!
  const status = messageTools().find(tool => tool.name === "delivery_status")!
  const accepted = { request, state: "accepted", session }
  let receipt: Record<string, unknown> = { ...accepted, session_ref: "0/3950" }
  const started = await start.run({
    url, async fetch(route, init) {
      expect(route).toBe("/v1/delivery/start")
      expect(JSON.parse(String(init.body))).toEqual({ machine: "work-m5", text: "synthetic task", id: request, from: "ses_sender" })
      return Response.json(receipt)
    },
  }, { request, machine: "work-m5", text: "synthetic task" }, context)
  const compact = { request, state: "accepted", session: "0/3950", machine: "work-m5", url: `${url}/sessions/0/3950` }
  expect(JSON.parse(started)).toEqual(compact)

  const check = async () => JSON.parse(await status.run({
    url, async fetch(route, init) {
      expect(route).toBe(`/v1/delivery/${request}`)
      expect(init.method).toBe("GET")
      return Response.json(receipt)
    },
  }, { request }, context))
  expect(await check()).toEqual(compact)
  receipt = { request, state: "uncertain", possible_session: session, possible_session_ref: "0/3950" }
  expect(await check()).toEqual({ request, state: "uncertain", possible_session: "0/3950", machine: "work-m5" })
  receipt = accepted
  expect(await check()).toEqual({ ...accepted, url: `${url}/sessions/${session}` })
  receipt = { ...accepted, session_ref: "0/03950" }
  expect(await check()).toEqual({ error: { code: "delivery_outcome_unknown", request } })
  receipt = { ...accepted, session: "0/3950" }
  expect(await check()).toEqual({ error: { code: "delivery_outcome_unknown", request } })
})

test("agent messages carry the tool context sender on the archive route", async () => {
  const send = messageTools().find(tool => tool.name === "send_message")!
  const request = Bun.randomUUIDv7()
  const input = { session: "0/3950", text: "Synthetic message", request }
  const context = { sessionID: "ses_sender" }
  let calls = 0
  const archive = {
    url: "https://spool.example", async fetch(route: string, init: RequestInit) {
      calls++
      expect(route).toBe("/v1/delivery/message")
      expect(JSON.parse(String(init.body))).toEqual({ session: input.session, text: input.text, id: request, from: "ses_sender" })
      return Response.json({ error: { code: "session_unmanaged" } }, { status: 409 })
    },
  }
  expect(JSON.parse(await send.run(archive, input, context))).toEqual({ error: { code: "session_unmanaged" } })
  expect(JSON.parse(await send.run(archive, { ...input, from: context.sessionID }, context))).toEqual({ error: { code: "malformed_request" } })
  expect(calls).toBe(1)
})
