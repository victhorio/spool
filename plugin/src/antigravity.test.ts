import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import { conversation, conversationLog, logSteps } from "../../dev/antigravity"
import { waitFor } from "../../dev/command"
import { Antigravity, transcript } from "./antigravity"
import { projectMessage } from "./projection"
import { Sync } from "./sync"

test("missing results leave their own tool slot empty; interruptions remain visible", () => {
  const log = logSteps(
    { type: "USER_INPUT", content: "<USER_REQUEST>Check</USER_REQUEST>" },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "first", args: {} }, { name: "second", args: {} }] },
    { type: "GENERIC", step_index: 3, content: "second result", exit_code: 1 },
    { type: "PLANNER_RESPONSE", step_index: 4, status: "INTERRUPTED" },
  )
  const { messages } = transcript(conversation, log)
  expect(messages[1]).toMatchObject({ content: [
    { name: "first", state: { status: "unknown" } },
    { name: "second", state: { status: "error", content: [{ text: "second result" }] } },
  ] })
  expect(projectMessage(messages[1]).conversation).toBe("")
  expect(messages[2]).toMatchObject({ error: "INTERRUPTED" })
  const abandoned = log + logSteps({ step_index: 5, type: "USER_INPUT", content: "Unanswered" })
  expect(transcript(conversation, abandoned)).toEqual(transcript(conversation, log))
  const unfinishedRewind = log + logSteps({ step_index: 1, type: "USER_INPUT", content: "Try again" })
  for (const invalid of [
    "", log.slice(0, -4), log + "{bad}\n", log + logSteps({ step_index: 3, type: "GENERIC" }), unfinishedRewind,
    ...[2, 3, 4].map(count => conversationLog.split("\n").slice(0, count).join("\n") + "\n"),
    logSteps({ type: "CHECKPOINT", content: "Only a summary" }),
    logSteps({ type: "USER_INPUT" }, { type: "PLANNER_RESPONSE", status: "RUNNING", content: "Partial" }),
  ]) {
    expect(() => transcript(conversation, invalid)).toThrow("invalid_transcript")
  }
})

test("periodic scans skip unchanged logs, keep the last good revision through partial writes and replace a rewound branch", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "spool-agy-"))
  const file = path.join(root, "brain", conversation, ".system_generated/logs/transcript_full.jsonl")
  const uploads: { base_revision: string | null; message_order: string[]; upsert_messages: unknown[] }[] = []
  let inventories = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method === "GET") {
      inventories++
      return Response.json({ sessions: [], next_cursor: null })
    }
    uploads.push(await request.json() as typeof uploads[number])
    return Response.json({ revision: String(uploads.length), changed: true })
  } })
  const checkpoints = new Map<string, unknown>()
  const ctx = { storage: {
    get: async (key: string) => checkpoints.get(key),
    set: async (key: string, value: unknown) => { checkpoints.set(key, value) },
  } } as unknown as Plugin.Context
  let scans = 0
  let reads = 0
  const source = new Antigravity(root)
  const lifetime = new AbortController()
  const sync = new Sync({ url: server.url.origin, sourceID: "agy", token: "synthetic", cachePrefix: "agy/" }, {
    format: source.format, version: source.version, scanInterval: 30,
    list(signal) { scans++; return source.list(signal) },
    read(id) { reads++; return source.read(id) },
  }, lifetime.signal, () => ctx)
  const running = sync.run()
  try {
    await Bun.write(file, conversationLog)
    await waitFor("first scan", async () => scans >= 3 && checkpoints.size || undefined, 2000)
    expect(reads).toBe(1)
    expect(uploads[0]?.message_order).toEqual(["step-0", "step-1", "step-4"])
    await Bun.write(file, conversationLog + '{"step_index":')
    await waitFor("partial write", async () => reads >= 2 || undefined, 2000)
    expect(uploads).toHaveLength(1)
    const replacement = logSteps(
      { type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>Different plan</USER_REQUEST>" },
      { type: "PLANNER_RESPONSE", step_index: 2, content: "Rescheduled." },
    )
    await Bun.write(file, conversationLog + replacement)
    await waitFor("rewind", async () => uploads.length === 2 || undefined, 2000)
    expect(uploads[1]).toMatchObject({ base_revision: "1", message_order: ["step-0", "step-1", "step-2"] })
    expect(uploads[1]!.upsert_messages).toHaveLength(2)
    expect(JSON.stringify(uploads[1])).not.toContain("liftoff")
    expect(inventories).toBe(1)
  } finally {
    lifetime.abort()
    await running
    server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
})
