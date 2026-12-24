import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { deliver } from "./delivery"

test("a message OpenCode rejects records failure without holding up the others", async () => {
  const polls: unknown[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    polls.push((await request.json() as { outcomes: unknown }).outcomes)
    const messages = polls.length === 1 ? [
      { id: "m1", session: "ses_bad", text: "one", from: null },
      { id: "m2", session: "ses_good", text: "two", from: null },
    ] : []
    if (polls.length === 2) stop.abort()
    return Response.json({ commands: messages.map((message) => ({
      ...message, kind: "message", replayed: false, expires_in_ms: 10_000,
    })) })
  } })
  const stop = new AbortController()
  const prompted: string[] = []
  const client = {
    session: {
      active: async () => ({}),
      prompt: async ({ id, sessionID }: { id: string; sessionID: string }) => {
        // The client's declared-error shape: an Error carrying the server's tag.
        if (sessionID === "ses_bad") throw Object.assign(new Error("gone"), { _tag: "LocationNotFoundError" })
        prompted.push(sessionID)
        return { id, sessionID }
      },
    },
  } as unknown as OpenCodeClient
  try {
    await deliver({ url: server.url.origin, token: "t" }, async () => client, stop.signal)
  } finally { server.stop(true) }
  expect(prompted).toEqual(["ses_good"])
  expect(polls[1]).toEqual([
    { id: "m1", result: { state: "failed", code: "opencode_rejected" } },
    { id: "m2", result: { state: "accepted" } },
  ])
})

test("a delayed poll cannot give an expired prompt a new deadline", async () => {
  const stop = new AbortController()
  const polls: unknown[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    polls.push((await request.json() as { outcomes: unknown }).outcomes)
    if (polls.length === 1) {
      // The reported budget is time left at offer, before the response stalls.
      await Bun.sleep(120)
      return Response.json({ commands: [
        { id: "expired", session: "ses_expired", text: "Must not run", expires_in_ms: 40 },
        { id: "live", session: "ses_live", text: "Still within deadline", expires_in_ms: 10_000 },
      ].map((command) => ({ ...command, kind: "message", replayed: false, from: null })) })
    }
    stop.abort()
    return Response.json({ commands: [] })
  } })
  const prompted: string[] = []
  const client = {
    session: {
      active: async () => ({}),
      prompt: async ({ id, sessionID }: { id: string; sessionID: string }) => {
        prompted.push(sessionID)
        return { id, sessionID }
      },
    },
  } as unknown as OpenCodeClient
  try {
    await deliver({ url: server.url.origin, token: "t" }, async () => client, stop.signal)
  } finally { server.stop(true) }
  expect(prompted).toEqual(["ses_live"])
  expect(polls[1]).toEqual([{ id: "live", result: { state: "accepted" } }])
})

test("a replayed start acknowledges its pending prompt without validating today's model inventory", async () => {
  const stop = new AbortController()
  const polls: { model_selection: boolean; outcomes: unknown[] }[] = []
  const sessionID = "ses_previous_start"
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    polls.push(await request.json() as typeof polls[number])
    if (polls.length === 2) stop.abort()
    return Response.json({ commands: polls.length === 1 ? [{
      id: "prior-start", session: sessionID, kind: "start", directory: null,
      model: "provider/removed-model", text: "Already admitted", replayed: true, expires_in_ms: 10_000, from: null,
    }] : [] })
  } })
  const client = {
    session: {
      active: async () => ({}),
      inbox: { list: async () => [{ id: "msg_spool_priorstart", sessionID, type: "user" }] },
    },
  } as unknown as OpenCodeClient
  try {
    await deliver({ url: server.url.origin, token: "t" }, async () => client, stop.signal)
  } finally { server.stop(true) }
  expect(polls[0]?.model_selection).toBe(true)
  expect(polls[1]?.outcomes).toEqual([{ id: "prior-start", result: { state: "accepted" } }])
})
