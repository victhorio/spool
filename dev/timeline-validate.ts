import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { projectMessage } from "../transcript/projection"
import { requestReader } from "../plugin/src/retrieval"
import { testArchive } from "./archive"
import { saveTranscript } from "../plugin/src/transcript"
import { waitFor } from "./command"
import { LocalStack } from "./stack"
import { decodeExport, largeTranscript } from "./transcript-fixture"

const local = path.resolve(import.meta.dir, "../.local")
await mkdir(local, { recursive: true })
const root = await mkdtemp(path.join(local, "timeline-validate-"))
const stack = new LocalStack(root)
const releaseSignals = stack.handleSignals()

try {
  const override = path.join(root, "evidence.yaml")
  await Bun.write(override, `services:
  server:
    environment:
      SPOOL_COMPRESS_DETAILS: "1"
`)
  await stack.compose("--file", override, "up", "--build", "--detach", "--wait", "db", "server")
  await stack.ready()
  const source = await stack.source("timeline")
  const other = await stack.source("other")
  const archive = testArchive(stack.url, source.token)
  const session = "synthetic-review"
  const reference = `${source.source_id}/${session}`
  const collectorOnly = "Collector-only zircon rendering"
  const evidence = "… raw-tool-needle 🚀\n" + "captured details\n".repeat(2500)
  const messages = [
    { id: "prompt", type: "user", text: "Investigate the skyline revision. Review Cobalt: s9 r8.", files: [{ type: "file", data: "aGVsbG8=" }] },
    { id: "mid-turn", type: "assistant", content: [
      { type: "text", text: "The skyline has a gating condition. S9." },
      { type: "tool", id: "shell-1", name: "shell", state: { status: "completed", input: "inspect", content: [{ type: "text", text: evidence }] } },
      { type: "text", text: "Progress continues across the boundary. " + "📎 ".repeat(14000) + "Later speech zephyr." },
      { type: "tool", id: "delegate-1", name: "subagent", state: {
        status: "completed", input: { description: "Cobalt replica audit R8" }, metadata: { sessionID: "child", status: "running" },
        content: [{ type: "text", text: "Delegation tool output fixture" }],
      } },
    ] },
    { id: "report", type: "synthetic", text: "unsearchable handoff payload", metadata: { source: "subagent", childID: "child", state: "cancelled" } },
    { id: "checkpoint", type: "compaction", reason: "auto", status: "completed", summary: "Preserved checkpoint evidence" },
  ]
  const headers = { authorization: `Bearer ${source.token}`, "content-type": "application/json" }
  const lookupRef = (id: string) => `SELECT session_ref('${source.source_id}'::uuid,'${id}')`
  async function capture(base: string | null, entries: ({ id: string } & Record<string, unknown>)[], changed = entries, token = source.token) {
    const response = await fetch(`${stack.url}/v1/sync/sessions/${session}/snapshot`, {
      method: "POST", headers: { ...headers, authorization: `Bearer ${token}` },
      body: JSON.stringify({
        base_revision: base, format: "opencode.v2", upstream_version: "synthetic", collector_version: "synthetic",
        captured_at: "2023-01-01T10:30:30Z", info: { id: session, title: "Historical fixture" },
        upsert_messages: changed, message_order: entries.map(m => m.id),
        retrieval: {
          version: 1, repository: null, title: "Historical fixture", activity: 1672569030000,
          messages: changed.map(m => m.id === "mid-turn"
            // An old/client projection cannot make fabricated evidence discoverable.
            ? { id: m.id, role: "assistant", text: collectorOnly, conversation: "", conversation_spans: [],
                tools: collectorOnly, tool_spans: [[0, Buffer.byteLength(collectorOnly)]] }
            : projectMessage(m)),
        },
      }),
    })
    assert.equal(response.status, base ? 200 : 201, await response.text())
  }

  await capture(null, messages)
  await capture(null, [{ id: "foreign", type: "user", text: "A different source. R8." }], undefined, other.token)
  const shortReference = await stack.sql(lookupRef(session))
  const discover = async (query: string) => {
    const result = JSON.parse(await requestReader(archive, "find", { query }, { timeline: true }))
    assert(!result.error, JSON.stringify(result))
    return result.sessions
  }
  const [found] = await waitFor("archive-owned progress search", async () => {
    const sessions = await discover("gating continues")
    return sessions.length ? sessions : undefined
  }, 15000)
  assert.equal(found.session, shortReference)
  assert.equal(found.match.entry, "mid-turn")
  assert.equal(found.match.kind, "speech")
  assert.equal(new URL(found.match.url).searchParams.get("revision"), "1")
  const brief = JSON.parse(await requestReader(archive, "read", { cursor: found.match.read_cursor }))
  assert.match(brief.messages[0].text, /gating condition/)
  assert.equal(brief.messages[0].part, 0)
  assert.doesNotMatch(JSON.stringify(brief), /raw-tool-needle/)
  const searchEvidence = async () => JSON.parse(await requestReader(archive, "search", {
    session: reference, query: "raw-tool-needle", include_tools: true,
  }, { timeline: true }))
  const scoped = await searchEvidence()
  assert.equal(scoped.matches[0].index, 2)
  assert.equal(scoped.matches[0].part, 1)
  const read = JSON.parse(await requestReader(archive, "read", { cursor: scoped.matches[0].read_cursor }))
  assert.match(read.messages[0].text, /raw-tool-needle/)
  assert.ok(read.next_cursor)
  const scopedQuery = (query: string) => requestReader(archive, "search", {
    session: reference, query, include_tools: true,
  }, { timeline: true }).then(JSON.parse)
  assert.deepEqual((await scopedQuery("collector-only zircon")).matches, [])
  assert.equal((await scopedQuery("compaction completed")).matches[0].kind, "compaction")
  const delegationOutput = (await scopedQuery("delegation tool output fixture")).matches[0]
  const outputFromCursor = JSON.parse(await requestReader(archive, "read", { cursor: delegationOutput.read_cursor }))
  const outputFromUrl = JSON.parse(await requestReader(archive, "read", { session: delegationOutput.url }, { timeline: true }))
  assert.deepEqual(outputFromUrl, outputFromCursor)
  assert.match(outputFromUrl.messages[0].text, /Delegation tool output fixture/)
  const [later] = await discover("speech zephyr")
  const late = JSON.parse(await requestReader(archive, "read", { cursor: later.match.read_cursor }))
  assert.ok(late.messages[0].offset_bytes > 60000)
  assert.equal(late.messages[0].part, 2)
  assert.match(late.messages[0].text, /Later speech zephyr/)
  assert.doesNotMatch(late.messages[0].text, /\ufffd/)
  assert.deepEqual(JSON.parse(await requestReader(archive, "read", { session: later.match.url })), late)
  assert.deepEqual(await discover("raw-tool-needle"), [])
  assert.deepEqual(await discover("unsearchable handoff"), [])
  assert.deepEqual(await discover("gating Cobalt"), [], "A shortlist candidate is not an exact hit")
  assert.equal((await discover("S9"))[0]?.match.entry, "mid-turn")
  assert.equal((await discover("s9 r8"))[0]?.match.entry, "prompt", "Short terms cannot be stitched across speech and an event")
  assert.equal((await discover("s9 Cobalt"))[0]?.match.entry, "prompt")
  assert.deepEqual(await discover("%_"), [], "Wildcard characters are literal")
  const firstShortPage = await waitFor("short discovery continuation", async () => {
    const page = JSON.parse(await requestReader(archive, "find", { query: "r8", limit: 1 }, { timeline: true }))
    assert(!page.error, JSON.stringify(page))
    return page.next_cursor ? page : undefined
  })
  const lastShortPage = JSON.parse(await requestReader(archive, "find", { cursor: firstShortPage.next_cursor }, { timeline: true }))
  assert.equal(lastShortPage.next_cursor, null)
  assert.deepEqual([...firstShortPage.sessions, ...lastShortPage.sessions], await discover("r8"))
  assert.equal((await discover("skyline Cobalt"))[0]?.match.entry, "prompt", "Skip the newer candidate that only matches across an event boundary")
  assert.equal((await discover("Cobalt audit"))[0]?.match.kind, "delegation_call")
  assert.equal((await discover("delegation cancelled"))[0]?.match.kind, "delegation_report")
  assert.equal((await discover("automatic compaction")).length, 0)
  assert.equal((await discover("compaction auto"))[0]?.match.kind, "compaction")
  console.log("PASS historical discovery uses captured speech, delegation and compaction; tool evidence is scoped")

  const file = path.join(root, "verified.ndjson")
  const receipt = JSON.parse(await saveTranscript(archive, { session: reference, revision: "1", path: file }, undefined, true))
  assert.equal(receipt.verified, true, JSON.stringify(receipt))
  assert.equal(receipt.renderings_without_capture_digest, 0)
  const rows = decodeExport(await Bun.file(file).text())
  assert.deepEqual(rows.slice(1, -1).map(row => row.original), messages.map(m => JSON.stringify(m)))
  assert.equal(rows[2].rendering, collectorOnly)
  assert.equal(rows[2].rendering_verified, true)
  assert.equal((JSON.parse(await saveTranscript(archive, { session: reference, path: file }, undefined, true))).error.code, "destination_exists")
  console.log("PASS local transcript verifies exact originals, renderings and revision without overwriting a destination")

  const readCursor = (cursor: string) => requestReader(archive, "read", { cursor }).then(JSON.parse)
  const readLink = (url: string) => requestReader(archive, "read", { session: url }).then(JSON.parse)
  const longRead = JSON.parse(await requestReader(archive, "read", {
    session: reference, start: 2, include_details: false,
  }, { timeline: true }))
  assert.ok(longRead.next_cursor)
  await stack.admin("session", "rebuild-timeline", source.source_id, session)
  await waitFor("unchanged timeline rebuilt", async () => (await searchEvidence()).matches.length || undefined)
  assert.deepEqual(await readCursor(scoped.matches[0].read_cursor), read)
  assert.deepEqual(await readLink(scoped.matches[0].url), read)
  assert.equal((await discover("gating continues"))[0]?.match.url, found.match.url)

  // Publish a changed interpretation without changing the originals or taking the old offsets out of range.
  await stack.sql(`UPDATE timeline_entries SET items=jsonb_set(items,'{2,text}',
    to_jsonb(repeat('Earlier context. ',10000) || (items #>> '{2,text}')))
    WHERE source_id='${source.source_id}' AND session_id='${session}' AND message_id='mid-turn'`)
  assert.equal((await readCursor(later.match.read_cursor)).error.code, "passage_changed")
  assert.equal((await readLink(later.match.url)).error.code, "passage_changed")
  assert.equal((await readCursor(longRead.next_cursor)).error.code, "passage_changed")
  assert.deepEqual(await readCursor(found.match.read_cursor), brief)
  await stack.sql(`UPDATE timeline_entries SET tools=jsonb_set(tools,'{0,text}',
    to_jsonb(repeat('Earlier tool context. ',10000) || (tools #>> '{0,text}')))
    WHERE source_id='${source.source_id}' AND session_id='${session}' AND message_id='mid-turn'`)
  assert.equal((await readCursor(read.next_cursor)).error.code, "passage_changed")
  await stack.sql(`UPDATE timeline_entries SET tools=NULL
    WHERE source_id='${source.source_id}' AND session_id='${session}' AND message_id='mid-turn'`)
  const partial = await scopedQuery("gating")
  assert.equal(partial.matches[0].entry, "mid-turn")
  assert.deepEqual(partial.coverage, { pending: false, incomplete: true })
  const sameExport = path.join(root, "rebuilt.ndjson")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: reference, revision: "1", path: sameExport }, undefined, true)).verified, true)
  assert.equal(await Bun.file(sameExport).text(), await Bun.file(file).text())
  console.log("PASS citations retain unchanged text or report staleness; optional tool loss leaves speech and exact exports intact")

  const follow = { id: "follow", type: "user", text: "Resumed the skyline after a break" }
  const edited = { ...messages[1]!, content: [{ type: "text", text: "New skyline conclusion" }] }
  await capture("1", [messages[0]!, edited, messages[2]!, messages[3]!, follow], [edited, follow])
  assert.deepEqual(await discover("gating"), [])
  const stale = JSON.parse(await requestReader(archive, "read", { cursor: found.match.read_cursor }))
  assert.equal(stale.error.code, "session_changed")
  await waitFor("projection catches up after resume", async () => (await discover("skyline conclusion")).length || undefined)
  assert.equal((await discover("delegation cancelled"))[0]?.match.entry, "report")
  assert.equal((JSON.parse(await saveTranscript(archive, { session: reference, revision: "1", path: path.join(root, "stale.ndjson") }, undefined, true))).error.code, "session_changed")
  assert.equal(await stack.sql(`SELECT revision FROM sessions WHERE source_id='${source.source_id}' AND session_id='${session}'`), "2")
  console.log("PASS resume invalidates stale interpretations and citations, preserving unchanged historical events")

  const rawSession = "44e3188c-f198-43cb-bab2-4384803fbffa"
  const rawReference = `${source.source_id}/${rawSession}`
  const rawPrompt = { id: "step-1", type: "user", text: "Rewind the historical sketch" }
  const rawReply = { id: "step-2", type: "assistant", content: [
    { type: "text", text: "Partway through the sketch 😄" },
    { type: "tool", name: "read_file", state: { status: "completed", content: [{ type: "text", text: "💬 Café 東京 original-canvas" }] } },
  ] }
  async function rewind(base: string | null, prompt: typeof rawPrompt, id = rawSession) {
    const changed = [prompt, rawReply]
    const response = await fetch(`${stack.url}/v1/sync/sessions/${id}/snapshot`, {
      method: "POST", headers,
      body: JSON.stringify({
        base_revision: base, format: "antigravity.v1", upstream_version: "synthetic", collector_version: "synthetic",
        captured_at: "2023-01-01T10:30:30Z", info: { id, title: "Historical raw fixture" },
        upsert_messages: changed, message_order: changed.map(message => message.id),
        ...(base ? { rewinds: [prompt.id], retrieval: {
          version: 1, title: "Historical raw fixture", repository: null, activity: 1672569030000, messages: changed.map(projectMessage),
        } } : {}),
      }),
    })
    assert.equal(response.status, base ? 200 : 201, await response.text())
  }
  await rewind(null, rawPrompt)
  const backedUpRef = await stack.sql(lookupRef(rawSession))
  assert.match(backedUpRef, /^0\/[1-9][0-9]*$/)
  const rawBefore = path.join(root, "raw-before.ndjson")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: rawReference, path: rawBefore }, undefined, true)).verified, true)
  const [rawHit] = await waitFor("discovery over raw-only capture", async () => {
    const sessions = await discover("historical sketch")
    return sessions.length ? sessions : undefined
  }, 15_000)
  assert.equal((await discover("Historical raw fixture"))[0]?.session, backedUpRef)
  assert.equal(rawHit.session, backedUpRef)
  assert.equal(decodeURIComponent(new URL(rawHit.match.url).pathname), `/sessions/${backedUpRef}`)
  const fromCitation = JSON.parse(await requestReader(archive, "read", { session: rawHit.match.url }, { timeline: true }))
  assert.equal(fromCitation.messages[0].text, rawPrompt.text)
  const rawEvidence = JSON.parse(await requestReader(archive, "search", {
    session: rawReference, query: "Café 東京 original-canvas", include_tools: true,
  }, { timeline: true }))
  assert.equal(new URL(rawEvidence.matches[0].url).searchParams.get("passage"), rawEvidence.matches[0].read_cursor)
  const rawRead = JSON.parse(await requestReader(archive, "read", { cursor: rawEvidence.matches[0].read_cursor }))
  assert.match(rawRead.messages[0].text, /💬 Café 東京 original-canvas/)
  const partLink = JSON.parse(await requestReader(archive, "read", { session: rawEvidence.matches[0].url }, { timeline: true }))
  assert.equal(partLink.messages[0].part, 1)
  assert.match(partLink.messages[0].text, /💬 Café 東京 original-canvas/)
  const rawExport = path.join(root, "raw.ndjson")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: rawReference, path: rawExport }, undefined, true)).verified, true)
  const records = (await Bun.file(rawExport).text()).trimEnd().split("\n").slice(1, -1).map(line => JSON.parse(line))
  assert.deepEqual(records.map(record => record.original), [rawPrompt, rawReply].map(record => JSON.stringify(record)))
  assert.equal(records[1].rendering, null)
  assert.equal(records[1].rendering_verified, null)
  assert.equal(records[1].tool_spans, null)
  assert.equal(await Bun.file(rawBefore).text(), await Bun.file(rawExport).text())
  const archivedRead = JSON.parse(await requestReader(archive, "read", {
    session: rawReference, start: 2, include_details: true,
  }, { timeline: true }))
  assert.match(archivedRead.messages[0].text, /Café 東京 original-canvas/)
  await stack.sql(`DELETE FROM timeline_entries WHERE source_id='${source.source_id}' AND session_id='${rawSession}' AND message_id='step-1'`)
  assert.equal(JSON.parse(await stack.admin("session", "rebuild-timeline", source.source_id, rawSession)).queued, 2)
  await waitFor("historical interpretation rebuilt", async () => (await discover("historical sketch")).length || undefined)

  async function agent(route: string, body: object, status = 200) {
    const response = await fetch(`${stack.url}/v1/agent/${route}`, {
      method: "POST", headers: { ...headers, "spool-reader-url": stack.url },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.equal(response.status, status, JSON.stringify(result))
    return result
  }
  const { sessions: [legacyHit] } = await agent("discover", { query: "historical sketch" })
  assert.equal(legacyHit.session, rawReference)
  const legacyCitation = new URL(legacyHit.match.url)
  assert.equal(decodeURIComponent(legacyCitation.pathname), `/sessions/${rawReference}`)

  await stack.compose("exec", "--no-TTY", "db", "pg_dump", "-U", "spool", "-d", "spool", "-Fc", "-f", "/tmp/spool-before-write.dump")
  const lostSession = "created-after-backup"
  const lostPrompt = { ...rawPrompt, text: "Only on the discarded branch" }
  await rewind(null, lostPrompt, lostSession)
  const lostRef = await stack.sql(lookupRef(lostSession))
  assert.match(lostRef, /^0\/[1-9][0-9]*$/)
  const lostHit = await waitFor("discarded session indexed", async () => (await discover(lostPrompt.text))[0])
  assert.equal(lostHit.session, lostRef)
  await rewind("1", { ...rawPrompt, text: "Replacement for the reused step" })
  assert.equal(JSON.parse(await requestReader(archive, "read", { session: rawHit.match.url }, { timeline: true })).error.code, "session_changed")
  assert.equal(JSON.parse(await requestReader(archive, "read", { cursor: rawEvidence.matches[0].read_cursor })).error.code, "session_changed")
  console.log("PASS a historical raw-only capture supports scoped UTF-8 evidence, exact export and citations fenced against step ID reuse")

  const [discarded] = await waitFor("discarded revision indexed", async () => {
    const hits = await discover("Replacement reused step")
    return hits.length ? hits : undefined
  })
  assert.equal(discarded.revision, "2")
  await stack.compose("stop", "server")
  assert.equal(await stack.compose("ps", "--status", "running", "--quiet", "server"), "")
  await stack.sql("CREATE DATABASE recovered")
  await stack.compose("exec", "--no-TTY", "db", "pg_restore", "-U", "spool", "-d", "recovered", "--exit-on-error", "/tmp/spool-before-write.dump")
  const recoveredSql = (sql: string) => stack.compose("exec", "--no-TTY", "db", "psql", "-U", "spool", "-d", "recovered", "-XAt", "-v", "ON_ERROR_STOP=1", "-c", sql)
  const restoredOverride = path.join(root, "restore.yaml")
  await Bun.write(restoredOverride, `services:
  server:
    environment:
      DATABASE_URL: postgres://spool:local-spool-only@db:5432/recovered
      SPOOL_REVISION_EPOCH: "1"
`)
  await stack.compose("--file", override, "--file", restoredOverride, "up", "--detach", "--wait", "server")
  await stack.ready()
  archive.url = stack.url
  await assert.rejects(
    stack.compose("exec", "--no-TTY", "-e", "SPOOL_REVISION_EPOCH=0", "server", "spool-server", "migrate"),
    /SPOOL_REVISION_EPOCH is older than this archive/,
  )
  const restoredFile = path.join(root, "restored.ndjson")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: rawReference, revision: "1", path: restoredFile }, undefined, true)).verified, true)
  assert.equal(await Bun.file(restoredFile).text(), await Bun.file(rawBefore).text())
  assert.equal(await recoveredSql(lookupRef(rawSession)), backedUpRef)
  const restoredHit = await agent("read?refs=short", { session: backedUpRef, revision: "1", timeline: true })
  assert.equal(restoredHit.session, backedUpRef)
  assert.equal(restoredHit.messages[0].text, rawPrompt.text)
  const restoredLegacy = await readLink(`${stack.url}${legacyCitation.pathname}${legacyCitation.search}${legacyCitation.hash}`)
  // Compose can assign the restored service a different loopback port.
  assert.deepEqual(restoredLegacy.messages, fromCitation.messages.map((message: { url: string }) => ({
    ...message, url: message.url.replace(legacyCitation.origin, stack.url),
  })))

  // The first new session reuses the backed-up counter's next value under the new epoch.
  const reusedSession = "created-after-restore"
  const reusedPrompt = { ...rawPrompt, text: "Only on the recovered branch" }
  await rewind(null, reusedPrompt, reusedSession)
  const reusedRef = await recoveredSql(lookupRef(reusedSession))
  assert.equal(reusedRef, `1/${lostRef.split("/")[1]}`)
  await waitFor("recovered session indexed", async () => (await discover(reusedPrompt.text))[0])
  assert.equal((await agent("read?refs=short", { session: reusedRef, timeline: true })).messages[0].text, reusedPrompt.text)
  assert.equal((await agent("read?refs=short", { session: lostRef, timeline: true }, 404)).error.code, "not_found")

  await rewind("1", { ...rawPrompt, text: "First write after the restore" })
  const staleAfterRestore = JSON.parse(await requestReader(archive, "read", { cursor: discarded.match.read_cursor }))
  assert.deepEqual(staleAfterRestore.error, { code: "session_changed", current_revision: "4294967297" })
  const newTombstone = JSON.parse(await stack.admin("session", "purge", source.source_id, "new-in-recovered-archive"))
  assert.equal(newTombstone.revision, "4294967297")
  assert.equal(JSON.parse(await stack.admin("session", "purge", source.source_id, reusedSession)).deleted, true)
  assert.equal(await recoveredSql(`SELECT ref FROM session_refs WHERE source_id='${source.source_id}' AND session_id='${reusedSession}'`), reusedRef)
  assert.equal((await agent("read?refs=short", { session: reusedRef, timeline: true }, 404)).error.code, "not_found")
  const refs = "SELECT source_id,session_id,ref FROM session_refs ORDER BY source_id,session_id"
  const beforeMigrate = await recoveredSql(refs)
  await stack.admin("migrate")
  await stack.admin("migrate")
  assert.equal(await recoveredSql(refs), beforeMigrate)
  assert.equal(await recoveredSql(lookupRef(rawSession)), backedUpRef)
  console.log("PASS database restore preserves exports and backed-up references, fences discarded addresses, and retains tombstones across migrations")

  async function seedRaw(id: string, message: object, info: { title?: string; [key: string]: unknown } = {}, projected = false, base: string | null = null, previous: string[] = []) {
    const original = { id: "entry", ...message }
    const response = await fetch(`${stack.url}/v1/sync/sessions/${encodeURIComponent(id)}/snapshot`, {
      method: "POST", headers,
      body: JSON.stringify({ base_revision: base, format: "opencode.v2", upstream_version: "synthetic", collector_version: "synthetic",
         captured_at: "2023-01-01T10:30:30Z", info: { id, title: id, ...info }, upsert_messages: [original], message_order: [...previous, original.id],
        ...(projected ? { retrieval: { version: 1, title: info.title ?? id, repository: null, activity: 1672569030000, messages: [projectMessage(original)] } } : {}),
      }),
    })
    const accepted = await response.json()
    assert.equal(response.status, base ? 200 : 201, JSON.stringify(accepted))
    const revision = base ? "4294967298" : "4294967297"
    assert.equal(accepted.revision, revision)
    return revision
  }

  const fallbackSession = "fallback_revision"
  const fallbackReference = `${source.source_id}/${fallbackSession}`
  const beforeFallback = await seedRaw(fallbackSession, { type: "user", text: "Speech prior to fallback" }, { title: "Original fallback title" }, true)
  const oldFallbackHit = await waitFor("old fallback citation", async () => (await discover("speech prior to fallback"))[0]?.match)
  // The old writer's message mutation must roll back with its rejected revision update.
  await assert.rejects(recoveredSql(`BEGIN;
    UPDATE messages SET detail=NULL,payload='{"id":"entry"}'::json,retrieval_text='stale digest on old writer'
    WHERE session_id='${fallbackSession}';
    UPDATE sessions SET revision=revision+1 WHERE session_id='${fallbackSession}'; COMMIT`),
  /writer does not maintain the archive snapshot contract/)
  assert.equal(await recoveredSql(`SELECT revision FROM sessions WHERE session_id='${fallbackSession}'`), beforeFallback)
  assert.equal(await recoveredSql(`SELECT detail IS NOT NULL FROM messages WHERE session_id='${fallbackSession}'`), "t")
  const pauseOverride = path.join(root, "pause.yaml")
  await Bun.write(pauseOverride, 'services:\n  server:\n    environment:\n      SPOOL_TIMELINE_WORKER: ""\n')
  await stack.compose("--file", override, "--file", restoredOverride, "--file", pauseOverride, "up", "--detach", "--wait", "server")
  await stack.ready()
  archive.url = stack.url
  const fallbackRevision = await seedRaw(fallbackSession, { id: "later", type: "user", text: "Accepted while interpretation was paused" },
    { title: "Updated fallback title" }, true, beforeFallback, ["entry"])
  assert.equal(await recoveredSql(`SELECT count(*) FROM timeline_entries WHERE session_id='${fallbackSession}' AND items IS NULL`), "1")
  const prefix = JSON.parse(await requestReader(archive, "read", { session: fallbackReference, start: 1, end: 2 }, { timeline: true }))
  assert.deepEqual(prefix.messages.map((message: { text: string }) => message.text), ["Speech prior to fallback"])
  assert.ok(prefix.next_cursor)
  assert.equal((await readCursor(prefix.next_cursor)).error.code, "timeline_pending")
  const unprojectedFile = path.join(root, "unprojected.ndjson")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: fallbackReference, revision: fallbackRevision, path: unprojectedFile }, undefined, true)).verified, true)
  assert.match(await Bun.file(unprojectedFile).text(), /Accepted while interpretation was paused/)
  const legacyWhilePaused = JSON.parse(await requestReader(archive, "read", { session: prefix.session, start: 2 }, { timeline: false }))
  assert.equal(legacyWhilePaused.messages[0].text, "Accepted while interpretation was paused")
  await stack.compose("--file", override, "--file", restoredOverride, "up", "--detach", "--wait", "server")
  await stack.ready()
  archive.url = stack.url
  const newFallbackHit = await waitFor("paused evidence caught up", async () => (await discover("Accepted while interpretation was paused"))[0]?.match)
  assert.equal((await readCursor(prefix.next_cursor)).messages[0].text, "Accepted while interpretation was paused")
  assert.equal((await discover("Updated fallback title"))[0]?.session, await recoveredSql(lookupRef(fallbackSession)))
  assert.deepEqual(await discover("Original fallback title"), [])
  assert.equal((await readCursor(oldFallbackHit.read_cursor)).error.code, "session_changed")
  assert.match((await readLink(newFallbackHit.url)).messages[0].text, /Accepted while interpretation was paused/)
  const rolledForwardExport = path.join(root, "rolled-forward.ndjson")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: fallbackReference, revision: fallbackRevision, path: rolledForwardExport }, undefined, true)).verified, true)
  assert.equal(await Bun.file(rolledForwardExport).text(), await Bun.file(unprojectedFile).text())
  console.log("PASS older writer transactions are rejected; the supported fallback captures and rolls forward with verified exports and current discovery")

  await seedRaw("aaa_opaque", { type: "unknown", opaque: { type: { toString: null } } }, {
    title: "x".repeat(1100) + " archived opaque title",
  })
  await seedRaw("aaa_lossy_child", { type: "assistant", content: [
    { type: "tool", id: "call", name: "subagent", state: {
      status: "completed", metadata: { sessionID: "\ud800", status: "running" },
    } },
    { type: "text", text: "Visible even without a valid child reference" },
  ] })
  await seedRaw("zzz_after_opaque", { type: "user", text: "Projection continued across the opaque fixture" })
  await waitFor("opaque evidence did not stall the next session", async () => (await discover("continued opaque fixture")).length || undefined)
  assert.equal(await recoveredSql("SELECT items IS NOT NULL FROM timeline_entries WHERE session_id='aaa_opaque'"), "t")
  assert.equal((await discover("archived opaque title"))[0]?.session, await recoveredSql(lookupRef("aaa_opaque")))
  assert.equal((await discover("visible valid child reference"))[0]?.session, await recoveredSql(lookupRef("aaa_lossy_child")))
  console.log("PASS accepted opaque JSON cannot stop the archive projector")

  const tool = { type: "tool", name: "\u0001".repeat(256), state: { status: "completed" } }
  // Exercise JSON escaping and the ID size limit on both origins. Blood's pinned
  // path router rejects encoded C0 bytes, independently of the archive's ID limit.
  const longId = '"'.repeat(510)
  await seedRaw(longId, { id: "\u0001".repeat(510), type: "assistant", content: [
    ...Array.from({ length: 12 }, () => tool),
    { type: "text", text: "The readable sentence survives large activity labels." },
  ] })
  await waitFor("large hints projected", async () => (await discover("readable sentence survives")).length || undefined)
  const bounded = JSON.parse(await requestReader(archive, "read", { session: `${source.source_id}/${longId}` }, { timeline: true }))
  assert.match(bounded.messages[0].text, /readable sentence survives/)
  assert.equal(bounded.next_cursor, null)

  await seedRaw("plain_rendering", { type: "user", text: "Original rendering marker. ".repeat(25_000) }, {}, true)
  assert.equal(await recoveredSql("SELECT detail IS NULL AND rendering_digest IS NOT NULL FROM messages WHERE session_id='plain_rendering'"), "t")
  const beforeDamage = path.join(root, "new-plain.ndjson")
  const verifiedPlain = JSON.parse(await saveTranscript(archive, { session: "plain_rendering", path: beforeDamage }, undefined, true))
  assert.equal(verifiedPlain.renderings_without_capture_digest, 0)
  await recoveredSql("UPDATE messages SET retrieval_text=replace(retrieval_text,'Original','Modified') WHERE session_id='plain_rendering'")
  const damaged = path.join(root, "damaged.ndjson")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: "plain_rendering", path: damaged }, undefined, true)).error.code, "export_failed")
  assert.equal(await Bun.file(damaged).exists(), false)
  await recoveredSql("UPDATE messages SET retrieval_text=replace(retrieval_text,'Modified','Original'), conversation_spans='[]' WHERE session_id='plain_rendering'")
  assert.equal(JSON.parse(await saveTranscript(archive, { session: "plain_rendering", path: damaged }, undefined, true)).error.code, "export_failed")
  await recoveredSql("UPDATE messages SET rendering_digest=NULL WHERE session_id='plain_rendering'")
  const legacyPlain = JSON.parse(await saveTranscript(archive, { session: "plain_rendering", path: damaged }, undefined, true))
  assert.equal(legacyPlain.verified, true)
  assert.equal(legacyPlain.renderings_without_capture_digest, 1)
  console.log("PASS text reads advance past large activity hints, and only capture-digested renderings can claim capture-time verification")

  await seedRaw("forked_session", { type: "assistant", content: messages[1]!.content }, {
    fork: { sessionID: session, boundary: { messageID: messages[1]!.id } },
  })
  const forkReference = await recoveredSql(lookupRef("forked_session"))
  const inherited = await waitFor("fork provenance", async () =>
    (await discover("Cobalt audit")).find((result: { session: string }) => result.session === forkReference))
  assert.equal(inherited.fork_session, shortReference)
  assert.equal(inherited.parent_session, null)
  const inheritedRead = JSON.parse(await requestReader(archive, "read", { cursor: inherited.match.read_cursor }))
  assert.equal(inheritedRead.fork_session, shortReference)

  let nested: unknown = new Array(295_000).fill(0)
  for (let level = 0; level < 115; level++) nested = [nested]
  await seedRaw("large_derived", {
    type: "assistant", extra: nested, content: [{ type: "text", text: "Speech beside structured context" }],
  })
  const [deep] = await waitFor("structured evidence remains searchable", async () => {
    const hits = await discover("speech beside structured")
    return hits.length ? hits : undefined
  })
  const structured = JSON.parse(await requestReader(archive, "search", {
    session: deep.session, query: "structured context", include_tools: true,
  }, { timeline: true }))
  assert.equal(structured.matches[0].entry, "entry")
  assert.deepEqual(structured.coverage, { pending: false, incomplete: false })
  await seedRaw("wide_tool", { type: "assistant", content: [
    { type: "text", text: "Speech beside sprawling tool output" },
    { type: "tool", name: "read", state: { content: new Array(1_600_000).fill(0) } },
  ] })
  await waitFor("speech survives optional tool budget", async () => (await discover("sprawling tool output")).length || undefined)
  const wideRead = JSON.parse(await requestReader(archive, "search", {
    session: "wide_tool", query: "sprawling tool output", include_tools: true,
  }, { timeline: true }))
  assert.equal(wideRead.matches[0].entry, "entry")
  assert.deepEqual(wideRead.coverage, { pending: false, incomplete: true })
  console.log("PASS both deep raw context and oversized tool text leave their speech searchable")

  const markerCount = 1_100_000
  await seedRaw("wide_activity", { type: "assistant", content: [
    { type: "text", text: "Speech before the optional markers" },
    ...new Array(markerCount).fill(null),
    { type: "text", text: "Speech after the optional markers" },
    { type: "tool", id: "delegation", name: "subagent", state: {
      status: "completed", input: { description: "Late delegation opal" },
    } },
    { type: "tool", name: "read", state: { content: "Scoped output after the display limit" } },
  ] })
  const lateSpeech = await waitFor("speech survives optional marker budget", async () =>
    (await discover("after speech optional markers"))[0]?.match)
  assert.equal(lateSpeech.part, markerCount + 1)
  assert.match((await readCursor(lateSpeech.read_cursor)).messages[0].text, /Speech after/)
  assert.equal((await discover("before speech optional markers"))[0]?.match.part, 0)
  assert.equal((await discover("Late delegation opal"))[0]?.match.kind, "delegation_call")
  const lateTool = JSON.parse(await requestReader(archive, "search", {
    session: "wide_activity", query: "scoped output after", include_tools: true,
  }, { timeline: true }))
  assert.deepEqual(lateTool.coverage, { pending: false, incomplete: false })
  assert.equal(lateTool.matches[0].part, markerCount + 3)
  assert.match((await readCursor(lateTool.matches[0].read_cursor)).messages[0].text, /Scoped output after/)
  console.log("PASS bounded display activity preserves speech, delegation and tool citations at their original part positions")

  const large = largeTranscript("large_export")
  const captureLarge = await fetch(`${stack.url}/v1/sync/sessions/large_export/snapshot`, { method: "POST", headers, body: large.body })
  assert.equal(captureLarge.status, 201, await captureLarge.text())
  const destination = path.join(root, "large.ndjson")
  const largeReceipt = JSON.parse(await saveTranscript(archive, { session: "large_export", path: destination }, undefined, true))
  assert.equal(largeReceipt.verified, true, JSON.stringify(largeReceipt))
  assert(largeReceipt.bytes > 64 * 1024 * 1024)
  const [manifest, entry] = decodeExport(await Bun.file(destination).text())
  assert.equal(manifest.info, large.info)
  assert(entry.original === large.original)
  assert(entry.rendering === large.rendering)
  assert.deepEqual(entry.conversation_spans, large.conversation_spans)
  console.log("PASS an upload near both capture limits round-trips exact originals, rendering and spans in bounded frames")
} finally {
  try { await stack.down(true) }
  finally { releaseSignals(); await rm(root, { recursive: true, force: true }) }
}
