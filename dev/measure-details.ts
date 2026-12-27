// Compare two fresh archives with the same exports, indexes, reads and sparse edits.
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { conversation } from "../transcript/outline"
import { projectRetrieval } from "../transcript/projection"
import { requestReader } from "../plugin/src/retrieval"
import { testArchive } from "./archive"
import { startAccess } from "./access"
import { buildArchiveServer } from "./archive-server"
import { command, waitFor } from "./command"
import { LocalStack, type Source } from "./stack"

const root = path.resolve(import.meta.dir, "..")
const local = path.join(root, ".local")
const count = 2_200
const page = 200
let seed = 314159
const random = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
const token = () => random().toString(36)
function data(n: number) {
  const bytes = Buffer.alloc(n)
  for (let i = 0; i < n; i++) bytes[i] = random() >>> 24
  return bytes.toString("base64")
}

function fixture(i: number) {
  const id = `msg_${i.toString().padStart(5, "0")}_${token()}`
  const time = { created: 1798142400123 + i }
  if (i % 10 < 2) return {
    id, time, type: "user", text: `Check the status of job ${token()}.\n世界\0`,
    files: i % 100 === 0 ? [{ type: "file", name: "capture.png", mime: "image/png", data: data(98304) }] : [],
  }
  const lines = i % 10 === 2 ? 0 : i % 10 === 3 ? 8 : random() % 190
  const content: unknown[] = []
  if (i % 4 < 2) content.push({
    type: "reasoning",
    text: Array.from({ length: 5 }, () => `The previous attempt at ${token()} changed an assumption about the stream. `).join(""),
    metadata: { opaque: data(i % 3 ? 240 : 4096) },
  })
  if (i % 3 === 1) content.push({ type: "text", text: `Checking ${token()} now.` })
  if (lines) {
    const text = Array.from({ length: lines }, (_, j) =>
      `2026-12-24T18:05:20.${j}Z  ${token()} src/component-${random() % 100}.ts:${random() % 10000} response ok ${data(10)}`,
    ).join("\n") + (i % 499 === 0 ? data(490000) : "") + "\ntraceEND"
    content.push({
      type: "tool", id: token(), name: "shell",
      state: { status: "completed", input: { command: `test ${token()}` }, content: [{ type: "text", text }] },
    })
  }
  if (i % 5 < 3 || !lines) content.push({
    type: "text", text: `Result: ${token()} Café 東京 → ${token()}.\n\n` + "The check succeeded. ".repeat(random() % 40),
  })
  return { id, time, type: "assistant", agent: "general", model: { id: "fixture" }, content }
}

const messages = Array.from({ length: count }, (_, i) => fixture(i))
// A long rendering with an unrelated high-entropy attachment previously
// fetched and decoded the entire attachment for every continuation.
const large = {
  id: "large", time: { created: 1234 }, type: "user", text: "mixed 東京 🧵\n".repeat(85_000),
  files: [{ type: "file", name: "capture.png", mime: "image/png", data: data(3_000_000) }],
}
const p95 = (v: number[]) => +v.sort((a, b) => a - b)[Math.floor(.95 * v.length)]!.toFixed(3)
const mib = (n: number) => +(n / 1048576).toFixed(3)

async function measure(binary: string, compress: boolean) {
  const directory = await mkdtemp(path.join(local, "details-"))
  const stack = new LocalStack(directory)
  const access = await startAccess()
  const log = path.join(directory, "server.log")
  let server: Bun.Subprocess | undefined
  try {
    await stack.compose("up", "-d", "--wait", "db")
    const addr = await stack.compose("port", "db", "5432")
    assert.match(addr, /^127\.0\.0\.1:\d+$/)
    const env = {
      ...access.env, ASSETS_DIR: directory,
      DATABASE_URL: `postgres://spool:local-spool-only@${addr}/spool`, SPOOL_COMPRESS_DETAILS: compress ? "1" : "0",
    }
    await command([binary, "migrate"], root, env)
    await Bun.write(path.join(directory, "index.html"), "<!doctype html>")
    server = Bun.spawn([binary, "serve", "0"], { cwd: root, env, stdout: "ignore", stderr: Bun.file(log) })
    const url = await waitFor("test server", async () => {
      const output = await Bun.file(log).text()
      if (server?.exitCode !== null) throw new Error(output)
      const bound = output.match(/spool-archive listening on (127\.0\.0\.1:\d+)/)?.[1]
      return bound ? `http://${bound}` : undefined
    })
    const { source_id, token }: Source = JSON.parse(await command([binary, "source", "add", "--label", "fixture"], root, env))
    const browser = async (route: string) => {
      const response = await fetch(`${url}/api/${route}`, { headers: { "cf-access-jwt-assertion": access.assertion } })
      assert.equal(response.status, 200)
      return response.text()
    }
    const sessions = Array.from({ length: count / page }, (_, i) => ({
      info: { id: `ses_batch_${i}`, location: {}, time: { updated: 1234 } },
      messages: messages.slice(i * page, (i + 1) * page), revision: 0,
    }))
    async function upload(session: typeof sessions[number], changes: typeof messages) {
      const body = JSON.stringify({
        format: "opencode.v2", base_revision: session.revision ? String(session.revision) : null,
        info: session.info, captured_at: new Date(), upstream_version: "test", collector_version: "test",
        message_order: session.messages.map(m => m.id), upsert_messages: changes,
        retrieval: projectRetrieval(session, changes, null),
      })
      const start = performance.now()
      const response = await fetch(`${url}/v1/sync/sessions/${session.info.id}/snapshot`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body,
      })
      assert(response.ok, await response.text())
      session.revision++
      return performance.now() - start
    }
    const wal = async () => Number(await stack.sql("SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0')"))
    const pid = String(server.pid)
    const cpuMs = async () => {
      const time = await command(["ps", "-p", pid, "-o", "time="])
      return Math.round(time.split(":").reduce((t, n) => t * 60 + Number(n), 0) * 1000)
    }
    const initial = await wal()
    const cpu = await cpuMs()
    let uploadMs = 0
    for (const s of sessions) uploadMs += await upload(s, s.messages)
    const uploadCpuMs = await cpuMs() - cpu
    await stack.sql("VACUUM ANALYZE messages")
    const inserted = await wal()
    const sizes = async () => (await stack.sql(`SELECT pg_table_size('messages'), pg_total_relation_size('messages'),
      count(detail) FROM messages`)).split("|").map(Number)
    const [table, total, packed] = await sizes()
    if (compress) assert(packed! > 0 && packed! < count, "expected mixed storage")
    else assert.equal(packed, 0)
    let rawBytes = 0
    let conversationBytes = 0
    for (const s of sessions) {
      const route = `sessions/${s.info.id}?limit=${page}`
      const result = await browser(route)
      assert.deepEqual(JSON.parse(result).messages, s.messages)
      assert(result.includes(JSON.stringify(s.messages)), "expected original JSON bytes")
      rawBytes += Buffer.byteLength(result)
      const brief = await browser(`${route}&view=conversation`)
      conversationBytes += Buffer.byteLength(brief)
      const expected = s.messages.map((m, i) => ({ id: m.id, index: i + 1, ...conversation(m) }))
      assert.deepEqual(JSON.parse(brief).messages, JSON.parse(JSON.stringify(expected)))
    }
    const reads = [], searches = [], edits = []
    for (let j = 0; j < 400; j++) {
      const i = (j * 157) % count
      const s = sessions[Math.floor(i / page)]!
      const session = s.info.id
      if (j % 4 === 0) {
        const index = j % 8 === 0 ? 2 : 9
        const edited = { ...s.messages[index]!, iteration: j }
        s.messages[index] = edited
        edits.push(await upload(s, [edited]))
      }
      const start = performance.now()
      const result = await browser(`message-detail?source=${source_id}&session=${session}&revision=${s.revision}&index=${i % page + 1}`)
      reads.push(performance.now() - start)
      assert(result === JSON.stringify(s.messages[i % page]))
      if (j % 2 === 0) {
        const start = performance.now()
        const hits = JSON.parse(await requestReader(testArchive(url, token), "search",
          { session, query: "traceEND", include_tools: true }, { timeline: false }))
        searches.push(performance.now() - start)
        assert.equal(hits.matches.length, 20)
        assert(hits.matches.every((m: { excerpt: string }) => m.excerpt.includes("traceEND")))
      }
    }
    const editedWal = await wal()
    const [, afterEdits] = await sizes()
    const session = "ses_large"
    const sample = { info: { id: session, location: {}, time: { updated: 1234 } }, messages: [large], revision: 0 }
    await upload(sample, sample.messages)
    assert.equal(await stack.sql("SELECT count(detail) FROM messages WHERE session_id='ses_large'"), "0")
    const expected = projectRetrieval(sample, sample.messages, null).messages[0]!.text
    const chunks: string[] = []
    const start = performance.now()
    let cursor: string | null = null
    do {
      const result: { messages: { text: string }[]; next_cursor: string | null } =
        JSON.parse(await requestReader(testArchive(url, token), "read",
          cursor ? { cursor } : { session, include_details: true }, { timeline: false }))
      chunks.push(result.messages[0].text)
      cursor = result.next_cursor
    } while (cursor)
    const largeReadMs = Math.round(performance.now() - start)
    assert.equal(chunks.join(""), expected)
    console.log({
      compress, count, packed, tableMiB: mib(table!), totalMiB: mib(total!), initialWalMiB: mib(inserted - initial),
      editedMiB: mib(afterEdits!), editWalMiB: mib(editedWal - inserted), uploadMs: Math.round(uploadMs), uploadCpuMs, editP95ms: p95(edits),
      detailP95ms: p95(reads), toolSearchP95ms: p95(searches), rawBytes, conversationBytes,
      largeReadMs, largePages: chunks.length,
    })
  } finally {
    server?.kill()
    await server?.exited
    await access.stop()
    await stack.down(true)
    await rm(directory, { recursive: true, force: true })
  }
}

await mkdir(local, { recursive: true })
const build = await mkdtemp(path.join(local, "measure-server-"))
try {
  const binary = await buildArchiveServer(root, path.join(build, "spool-archive"))
  await measure(binary, false)
  await measure(binary, true)
} finally {
  await rm(build, { recursive: true, force: true })
}
