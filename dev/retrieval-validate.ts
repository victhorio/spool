import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { JsonValue, SessionTransferData } from "@opencode/client"
import { command, waitFor } from "./command"
import { packPlugin, startOpenCode } from "./opencode"
import { attachDaemon, socketPath } from "./spool-client"
import { agentQuery, evidence, longText, needle, seed, location, type Host } from "./retrieval-fixture/conversations"
import { RetrievalRuntime } from "./retrieval-fixture/runtime"
import { DeliveryFixture, type DeliveryResult } from "./retrieval-fixture/delivery"
import { providerID } from "./retrieval-fixture/models"
import { artifactContent, artifactImage, artifactNames, imageReference } from "./retrieval-fixture/artifact-agent"

interface Source { source_id: string; token: string; alias?: string }
interface FoundSession { session: string; machine: string; parent_session: string | null; repository: string | null; revision: string; captured_at: string; message_count: number; status: string; match: { index: number; excerpt: string; read_cursor: string } | null }
interface Found { sessions: FoundSession[]; coverage: { total_sessions: number; indexed_sessions: number; unassigned_repository_sessions: number }; next_cursor: string | null }
interface Searched { session: string; parent_session: string | null; revision: string; matches: { index: number; excerpt: string; read_cursor: string; url: string }[]; next_cursor: string | null }
interface Read { session: string; parent_session: string | null; url: string; revision: string; messages: { index: number; id: string; role: string; text: string; offset_bytes: number; total_bytes: number; url: string; activity?: Record<string, JsonValue>[] }[]; next_cursor: string | null }

const repository = path.resolve(import.meta.dir, "..")
const root = await realpath(await mkdtemp(path.join(tmpdir(), "sr-")))
await chmod(root, 0o700)
const runtime = new RetrievalRuntime(root, repository)
const releaseSignals = runtime.handleSignals()
const hosts: Host[] = []
const cases: string[] = []
const delivery = new DeliveryFixture(root, runtime)
const names = { find: "spool_find_sessions", search: "spool_search_messages", read: "spool_read_messages" }
const repoKey = "github.com/synthetic-spool/retrieval-fixture"
const sharedID = "ses_retrieval_shared"
const worktreeID = "ses_retrieval_worktree"
let passed = false
let calls = 0
const quote = (text: string) => `'${text.replaceAll("'", "''")}'`
const pass = (name: string) => { cases.push(name); console.log(`PASS ${name}`) }

let plugin: Promise<string> | undefined
async function host(label: string, source: Source, proxy?: string, registerRemoteModel = true) {
  const tokenFile = path.join(root, `${label}.token`)
  await Bun.write(tokenFile, source.token)
  await chmod(tokenFile, 0o600)
  plugin ??= packPlugin(root)
  const hostRoot = path.join(root, label)
  const value = await startOpenCode(hostRoot, await plugin, socketPath(hostRoot), runtime.signal, [{ package: path.join(repository, "dev", "retrieval-fixture"),
    options: { query: agentQuery, expectedText: evidence,
      artifactFile: path.join(root, artifactImage),
      ...(registerRemoteModel ? { remoteModelDirectory: path.join(hostRoot, "project-b") } : {}) } }],
  { model: `${providerID}/availability` })
  await attachDaemon(value, { url: proxy ?? runtime.url, tokenFile, sourceAlias: source.alias })
  hosts.push(value)
  return value
}

async function activate(host: Host, directory: string) {
  await waitFor("real Spool and fixture plugin registration", async () => {
    const result = await host.client.plugin.list({ location: { directory } })
    const failure = result.data.find((plugin) => plugin.state.status === "failed")
    assert.equal(failure, undefined, JSON.stringify(failure))
    return ["spool", "spool-retrieval-fixture"].every((id) => result.data.some((plugin) => plugin.id === id && plugin.state.status === "active")) ? true : undefined
  }, 30_000, runtime.signal)
}

async function converged(host: Host, source: Source, id: string) {
  return waitFor(`capture to PostgreSQL: ${source.source_id}/${id}`, async () => {
    const expected = await host.client.experimental.session.export({ sessionID: id })
    const raw = await runtime.sql(`SELECT json_build_object('ref', session_ref(source_id,session_id), 'revision', revision::text, 'repository', repository,
      'info', info, 'messages', COALESCE((SELECT json_agg(json_build_array(payload, encode(detail,'base64')) ORDER BY position) FROM messages m
      WHERE m.source_id=s.source_id AND m.session_id=s.session_id), '[]'::json)) FROM sessions s
       WHERE source_id=${quote(source.source_id)} AND session_id=${quote(id)} AND archive_title IS NOT NULL AND deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM timeline_entries t WHERE t.source_id=s.source_id AND t.session_id=s.session_id AND t.items IS NULL)`)
    if (!raw) return undefined
    const actual = JSON.parse(raw)
    actual.messages = actual.messages.map(([payload, frame]: [unknown, string | null]) => {
      if (!frame) return payload
      const packed = Buffer.from(frame, "base64")
      assert.equal(packed[0], 1)
      const pair = Buffer.from(Bun.zstdDecompressSync(packed.subarray(1)))
      return JSON.parse(pair.toString("utf8", 0, pair.readUInt32LE(pair.length - 4)))
    })
    return isDeepStrictEqual(actual.info, expected.info) && isDeepStrictEqual(actual.messages, expected.messages) ? actual : undefined
  }, 30_000, runtime.signal)
}

async function tool<T>(host: Host, route: keyof typeof names, input: Record<string, JsonValue>): Promise<T> {
  return execute<T>(host, names[route], input)
}

async function execute<T>(host: Host, name: string, input: Record<string, JsonValue>): Promise<T> {
  const result = await host.client.rpc.call({ rpcID: "spool-retrieval-fixture", method: "execute", location: location(host),
    input: { tool: name, input, sessionID: sharedID } })
  assert.equal(typeof result.output?.content, "string", JSON.stringify(result))
  assert.ok(Buffer.byteLength(result.output.content) <= 24 * 1024, "Tool response exceeds the model-facing 24 KiB budget")
  calls++
  return JSON.parse(result.output.content) as T
}

async function findAll(host: Host, input: Record<string, JsonValue>) {
  let page = await tool<Found>(host, "find", input)
  const sessions = [...page.sessions]
  for (let pages = 1; page.next_cursor; pages++) {
    assert.ok(pages < 30, "Find cursor did not terminate")
    page = await tool<Found>(host, "find", { cursor: page.next_cursor })
    sessions.push(...page.sessions)
  }
  assert.equal(new Set(sessions.map((item) => item.session)).size, sessions.length, "Find pagination duplicated a session")
  return { sessions, coverage: page.coverage }
}

async function agent(host: Host, id: "general" | "explore", model = "availability") {
  const session = await host.client.session.create({ title: `Synthetic ${id} ${model}`, agent: id,
    model: { providerID, id: model }, location: location(host) })
  await host.client.session.prompt({ sessionID: session.id, text: "Run the deterministic synthetic retrieval validation. Do not use a live model." })
  await host.client.experimental.session.wait({ sessionID: session.id })
  const result = await host.client.experimental.session.export({ sessionID: session.id })
  const assistants = result.messages.filter((message) => message.type === "assistant")
  assert.ok(assistants.length, `No assistant output: ${JSON.stringify(result)}`)
  for (const message of assistants) assert.notEqual(message.finish, "error", JSON.stringify(message))
  const text = assistants.flatMap((message) => message.content.filter((part) => part.type === "text").map((part) => part.text)).join("\n")
  return { result, text }
}

let stops: PromiseSettledResult<void>[]
try {
  await runtime.up()
  const primary: Source = { ...JSON.parse(await runtime.admin("source", "add", "--label", "synthetic-retrieval-primary")), alias: "work-m5" }
  const secondary: Source = { ...JSON.parse(await runtime.admin("source", "add", "--label", "synthetic-retrieval-second-store")), alias: "home-m4" }
  const first = await host("opencode-primary", primary)
  let second = await host("opencode-second", secondary, delivery.url)
  const main = location(first).directory
  const worktree = path.join(first.root, "worktree")
  const clone = location(second).directory
  const alternate = location(second, "project-b").directory
  const git = (directory: string, ...args: string[]) => command(["git", ...args], directory, runtime.env)
  await git(main, "init", "--initial-branch=main")
  await Bun.write(path.join(main, "fixture.txt"), "Synthetic repository, no user files\n")
  await git(main, "add", "fixture.txt")
  await git(main, "commit", "--message", "Synthetic fixture")
  await git(main, "remote", "add", "origin", "git@github.com:Synthetic-Spool/Retrieval-Fixture.git")
  await git(main, "worktree", "add", "-b", "synthetic-worktree", worktree)
  await git(second.root, "clone", "--no-hardlinks", main, clone)
  await git(clone, "remote", "set-url", "origin", "https://github.com/synthetic-spool/retrieval-fixture.git")
  await git(second.root, "clone", "--no-hardlinks", main, alternate)
  await git(alternate, "remote", "set-url", "origin", "https://github.com/synthetic-spool/retrieval-fixture.git")
  await seed(first, sharedID, main, "main")
  await seed(first, worktreeID, worktree, "worktree")
  await seed(second, sharedID, clone, "clone")
  const unassignedID = "ses_retrieval_unassigned"
  await seed(first, unassignedID, location(first, "project-b").directory, "unassigned", worktreeID)
  await Promise.all([activate(first, main), activate(first, worktree), activate(second, clone)])
  const captured = await Promise.all([
    converged(first, primary, sharedID), converged(first, primary, worktreeID),
    converged(second, secondary, sharedID), converged(first, primary, unassignedID),
  ])
  assert.deepEqual(captured.map((item) => item.repository), [repoKey, repoKey, repoKey, null])
  const aliases = JSON.parse(await runtime.sql("SELECT json_object_agg(id, alias) FROM sources"))
  assert.equal(aliases[primary.source_id], primary.alias)
  assert.equal(aliases[secondary.source_id], secondary.alias)
  pass("actual OpenCode capture → Blood ingestion → PostgreSQL; source aliases registered and repository identity shared across checkout/worktree/clone")

  const listed = await first.client.rpc.call({ rpcID: "spool-retrieval-fixture", method: "tools", input: {}, location: location(first) })
  for (const name of Object.values(names)) assert.ok(listed.output.some((tool: { id: string }) => tool.id === name), `${name} is not registered`)
  const skills = await first.client.skill.list({ location: location(first) })
  assert.ok(skills.data.some((skill) => skill.id === "spool.searching-sessions"))
  const broad = await findAll(first, { query: needle, limit: 1 })
  const [reference, worktreeReference, secondReference, unassignedReference] = captured.map(item => item.ref)
  for (const item of captured) assert.match(item.ref, /^0\/[1-9]\d*$/)
  const choices = [`${primary.alias}/${sharedID}`, `${secondary.alias}/${sharedID}`].sort()
  assert.ok((await findAll(first, { query: reference })).sessions.some(item => item.session === reference))
  assert.deepEqual(broad.sessions.map((item) => item.session).sort(), [reference, worktreeReference, secondReference, unassignedReference].sort())
  assert.equal(broad.coverage.indexed_sessions, broad.coverage.total_sessions)
  assert.ok(broad.coverage.unassigned_repository_sessions >= 1)
  const filtered = await findAll(first, { query: needle.toUpperCase(), repository: repoKey, limit: 1 })
  assert.deepEqual(filtered.sessions.map((item) => item.session).sort(), [reference, worktreeReference, secondReference].sort())
  const found = filtered.sessions.find((item) => item.session === reference)!
  assert.equal(found.machine, primary.alias)
  assert.equal(filtered.sessions.find(item => item.session === secondReference)?.machine, secondary.alias)
  assert.equal(found.message_count, 4)
  assert.ok(Number.isFinite(Date.parse(found.captured_at)))
  assert.equal(found.revision, captured[0].revision)
  assert.ok(found.match?.read_cursor)
  const parent = worktreeReference
  assert.equal(broad.sessions.find((item) => item.session === unassignedReference)?.parent_session, parent)
  assert.equal((await tool<Searched>(first, "search", { session: unassignedID, query: needle })).parent_session, parent)
  assert.equal((await tool<Read>(first, "read", { session: unassignedID })).parent_session, parent)
  pass("public registration and skill discovery; cross-source find, exact repository filter, coverage and cursor-only pagination")

  assert.equal((await tool<Read>(first, "read", { session: worktreeID })).session, worktreeReference)
  const legacyReference = await tool<Read>(first, "read", { session: `${primary.source_id}/${sharedID}` })
  assert.equal(legacyReference.session, reference)
  assert.match(legacyReference.messages[0]!.text, /durable WAL fencing/)
  const ambiguous = await tool<{ error: { code: string; candidates: string[]; more: boolean } }>(first, "read", { session: sharedID })
  assert.equal(ambiguous.error.code, "ambiguous_session")
  assert.deepEqual(ambiguous.error.candidates.sort(), choices)
  assert.equal(ambiguous.error.more, false)
  assert.equal((await tool<Read>(first, "read", { session: secondReference })).session, secondReference)
  const linked = await tool<Read>(first, "read", { session: `${runtime.url}/sessions/${reference}#2` })
  assert.equal(linked.url, `${runtime.url}/sessions/${reference}`)
  assert.equal(linked.messages[0]!.index, 2)
  assert.deepEqual(Object.fromEntries(new URL(linked.messages[0]!.url).searchParams), {
    entry: `msg_${sharedID}_a`, revision: linked.revision,
  })
  assert.deepEqual(linked.messages[0]!.activity, [
    { kind: "reasoning", label: "Reasoning", part: 0 }, { kind: "tool", label: "shell", part: 1 },
  ])
  assert.doesNotMatch(linked.messages[0]!.text, /toolinputquartz|tooloutputquartz|reasoningonlyquartz/)
  const withoutProse = (await tool<Read>(first, "read", { session: reference, start: 4 })).messages[0]!
  assert.equal(withoutProse.role, "synthetic")
  assert.equal(withoutProse.text, "")
  assert.deepEqual(withoutProse.activity, [{ kind: "activity", label: "Synthetic captured continuation; no model was called" }])
  pass("registered tools resolve unique native IDs, legacy UUID references and reader links; ambiguous copies offer alias-qualified choices without merging stores")

  const search = await tool<Searched>(first, "search", { session: reference, revision: found.revision, query: needle, limit: 1 })
  assert.deepEqual(search.matches.map((match) => match.index), [2])
  assert.match(search.matches[0]!.excerpt, /second ordinary match/)
  assert.ok(search.matches[0]!.read_cursor.length <= 144, "Evidence cursor should stay compact with its 32-byte fingerprint")
  const ordinaryJump = await tool<Read>(first, "read", { cursor: search.matches[0]!.read_cursor })
  const link = new URL(search.matches[0]!.url)
  assert.equal(link.pathname, `/sessions/${reference}`)
  for (const address of [reference, `${primary.alias}/${sharedID}`, `${primary.source_id}/${sharedID}`]) {
    link.pathname = `/sessions/${address}`
    assert.deepEqual(await tool<Read>(first, "read", { session: link.href }), ordinaryJump)
  }
  link.pathname = `/sessions/${secondReference}`
  const wrongCopy = await tool<{ error: { code: string } }>(first, "read", { session: link.href })
  assert.equal(wrongCopy.error.code, "malformed_request")
  assert.equal(ordinaryJump.messages[0]!.offset_bytes, 0)
  assert.match(ordinaryJump.messages[0]!.text, /second ordinary match/)
  assert.doesNotMatch(ordinaryJump.messages[0]!.text, /toolinputquartz|reasoningonlyquartz/)
  assert.ok(search.next_cursor)
  const tail = await tool<Searched>(first, "search", { cursor: search.next_cursor })
  assert.deepEqual(tail.matches.map((match) => match.index), [1])
  assert.equal(tail.next_cursor, null)
  const evidencePage = await tool<Read>(first, "read", { cursor: tail.matches[0]!.read_cursor })
  assert.match(evidencePage.messages[0]!.text, /durable WAL fencing/)
  assert.match(evidencePage.messages[0]!.text, /\\u0000/)
  const fullPrompt = await tool<Read>(first, "read", { session: reference })
  assert.deepEqual(fullPrompt.messages[0]!.activity, [{ kind: "file", label: "synthetic.bin", mime: "application/octet-stream", part: 0 }])
  assert.ok(!evidencePage.messages[0]!.text.includes(Buffer.from("binaryonlyquartz").toString("base64")), "Read exposed inline binary data")
  const fullUser = await tool<Read>(first, "read", { session: reference, include_details: true })
  assert.match(fullUser.messages[0]!.text, /synthetic\.bin/)
  assert.doesNotMatch(fullUser.messages[0]!.text, new RegExp(Buffer.from("binaryonlyquartz").toString("base64")))
  const independent = await tool<Read>(first, "read", { session: secondReference, start: 1 })
  assert.match(independent.messages[0]!.text, /clone independent evidence/)
  assert.doesNotMatch(independent.messages[0]!.text, /durable WAL fencing/)
  for (const query of ["toolinputquartz", "tooloutputquartz", "reasoningonlyquartz", "binaryonlyquartz", "syntheticonlyquartz"]) {
    assert.deepEqual((await tool<Searched>(first, "search", { session: reference, query })).matches, [])
    const extended = await tool<Searched>(first, "search", { session: reference, query, include_tools: true })
    assert.deepEqual(extended.matches.map((match) => match.index), query.startsWith("tool") ? [2] : [])
  }
  const toolHit = await tool<Searched>(first, "search", { session: reference, query: "toolinputquartz", include_tools: true })
  assert.doesNotMatch(toolHit.matches[0]!.excerpt, /speculative|guess/)
  assert.equal(await runtime.sql(`SELECT count(*) FROM messages WHERE session_id=${quote(sharedID)} AND (detail IS NOT NULL OR retrieval_text IS NOT NULL)`), "0")
  const rawTool = await tool<Read>(first, "read", { cursor: toolHit.matches[0]!.read_cursor })
  assert.ok(rawTool.messages[0]!.offset_bytes < 1000)
  assert.doesNotMatch(rawTool.messages[0]!.text, /reasoningonlyquartz/)
  assert.match(rawTool.messages[0]!.text, /toolinputquartz/)
  assert.match(rawTool.messages[0]!.text, /tooloutputquartz/)
  pass("lightweight conversation reads retain activity, links and lineage; ordinary and tool searches jump to the matching view")

  let page = await tool<Read>(first, "read", { session: reference, revision: found.revision, start: 3, end: 4, include_details: true })
  const staleCursor = page.next_cursor
  assert.ok(staleCursor, `Long synthetic message must require continuation: ${JSON.stringify({
    error: (page as Read & { error?: object }).error,
    messages: page.messages?.map(({ index, offset_bytes, total_bytes }) => ({ index, offset_bytes, total_bytes })),
  })}`)
  const reconstructed = new Map<number, { text: string; total: number }>()
  for (let pages = 0; ; pages++) {
    assert.ok(pages < 100, "Read cursor did not terminate")
    for (const chunk of page.messages) {
      const previous = reconstructed.get(chunk.index) ?? { text: "", total: chunk.total_bytes }
      assert.equal(chunk.offset_bytes, Buffer.byteLength(previous.text), "Byte continuation skipped or duplicated data")
      assert.equal(chunk.total_bytes, previous.total)
      assert.doesNotMatch(chunk.text, /\ufffd/, "UTF-8 was split incorrectly")
      previous.text += chunk.text
      reconstructed.set(chunk.index, previous)
    }
    if (!page.next_cursor) break
    page = await tool<Read>(first, "read", { cursor: page.next_cursor })
  }
  assert.deepEqual([...reconstructed.keys()], [3, 4])
  for (const message of reconstructed.values()) assert.equal(Buffer.byteLength(message.text), message.total)
  assert.ok(reconstructed.get(3)!.text.includes(longText), "Continuation did not preserve the full original user text")
  assert.match(reconstructed.get(4)!.text, /Synthetic captured continuation/)
  pass("24 KiB bounded read continuation reconstructs long Unicode text and completes the requested inclusive range")

  const agentsBefore = await first.client.agent.list({ location: location(first) })
  const general = JSON.parse((await agent(first, "general")).text)
  const explore = JSON.parse((await agent(first, "explore")).text)
  for (const name of [...Object.values(names), ...artifactNames, "spool_save_transcript", "spool_send_message", "spool_list_machines", "spool_start_session", "spool_delivery_status"]) {
    assert.ok(general.tools.includes(name), `${name} missing from General`)
    assert.ok(!explore.tools.includes(name), `${name} unexpectedly granted to Explore`)
  }
  const scripted = await agent(first, "general", "scripted")
  assert.match(scripted.text, /Fixture evidence: .* message 1; durable WAL fencing/)
  const executed = scripted.result.messages.flatMap((message) => message.type === "assistant" ? message.content.filter((part) => part.type === "tool") : [])
  assert.deepEqual(executed.map((part) => part.name), ["skill", ...Object.values(names), "spool_save_transcript"])
  assert.ok(executed.every((part) => part.state.status === "completed"), JSON.stringify(executed))
  assert.deepEqual((await first.client.agent.list({ location: location(first) })).data.map(({ id, permissions }) => ({ id, permissions })),
    agentsBefore.data.map(({ id, permissions }) => ({ id, permissions })))
  pass("real General agent loop finds and reads evidence and saves a verified transcript; Explore permissions unchanged (scripted model)")

  assert.deepEqual(await converged(first, primary, sharedID), captured[0])
  assert.deepEqual(await tool<Read>(first, "read", { cursor: toolHit.matches[0]!.read_cursor }), rawTool)
  pass("tool evidence cursors and verified exports use the original-only capture")

  const image = Buffer.alloc(1024 * 1024 + 4096, 255)
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])
  await Bun.write(path.join(root, artifactImage), image)
  const publication = await agent(first, "general", "artifacts")
  const { artifact_id, page_id, attachment_id, revision, url } = JSON.parse(publication.text)
  const artifactCalls = publication.result.messages.flatMap(message => message.type === "assistant"
    ? message.content.filter(part => part.type === "tool") : [])
  assert.ok(artifactCalls.every(part => part.state.status === "completed"), JSON.stringify(artifactCalls))
  assert.deepEqual(artifactCalls.map(part => part.name).sort(), ["skill", "read", ...artifactNames].sort())
  assert.equal(url, `${runtime.url}/artifacts/${artifact_id}/pages/${page_id}`)
  const indexed = await execute<{ session: string; title: string }>(first, "spool_read_artifact", { artifact_id })
  assert.equal(indexed.session, await runtime.sql(`SELECT session_ref('${primary.source_id}', '${publication.result.info.id}')`))
  assert.equal(indexed.title, "Synthetic report, revised")
  const stale = await execute<{ error: { code: string; current_revision: string } }>(second, "spool_update_page", {
    page_id, expected_revision: "1", delete: true,
  })
  assert.deepEqual(stale.error, { code: "revision_conflict", current_revision: revision })
  const received = await execute<{ path: string; revision: string }>(second, "spool_read_page", { page_id })
  assert.equal(received.revision, revision)
  assert.equal(await readFile(received.path, "utf8"), artifactContent.replace("cold start", "a cold start") + imageReference)
  assert.deepEqual(await readFile(path.join(path.dirname(received.path), artifactImage)), image)
  const deleted = await execute(first, "spool_update_page", { page_id, expected_revision: revision, delete: true })
  assert.deepEqual(deleted, { page_id })
  const empty = await execute<{ pages: unknown[]; attachments: { attachment_id: string }[] }>(first, "spool_read_artifact", { artifact_id })
  assert.deepEqual(empty.pages, [])
  assert.deepEqual(empty.attachments.map(attachment => attachment.attachment_id), [attachment_id])
  pass("scripted General agent loads the packaged publishing skill and exercises all nine tools with a byte-exact >1 MiB attachment; a second machine reads the revised page bundle and cannot delete a stale revision")

  // A session on the first machine, using the fixture model so delivery runs a real agent loop without a live model.
  const target = await first.client.session.create({ title: "Synthetic message target", agent: "general",
    model: { providerID, id: "availability" }, location: location(first) })
  await first.client.session.prompt({ sessionID: target.id, text: "Start the synthetic message target." })
  await first.client.experimental.session.wait({ sessionID: target.id })
  const targetCapture = await converged(first, primary, target.id)
  const online = await waitFor("both machines polling", async () => {
    const found = await tool<Found>(second, "find", { query: "Synthetic message target" })
    return found.sessions[0]?.status === "idle" ? found.sessions[0] : undefined
  }, 30_000, runtime.signal)
  assert.equal(online.session, targetCapture.ref)
  const sent = await execute<DeliveryResult>(second, "spool_send_message", { session: online.session, text: "Summarize the archive for me." })
  assert.match(sent.state, /^(queued|accepted)$/)
  const expectedPrompt = `<spool>From agent ${secondReference} on ${secondary.alias}, not the user.</spool>\n\nSummarize the archive for me.`
  const answered = await waitFor("message delivered and answered", async () => {
    const result = await first.client.experimental.session.export({ sessionID: target.id })
    const index = result.messages.findIndex((message) => message.type === "user" && message.text === expectedPrompt)
    const reply = index >= 0 ? result.messages.slice(index + 1).find((message) => message.type === "assistant") : undefined
    return reply?.type === "assistant" && reply.finish === "stop" ? result : undefined
  }, 30_000, runtime.signal)
  assert.equal(answered.messages.filter((message) => message.type === "user").length, 2, "the message must be prompted once")
  await waitFor("delivery acknowledged", async () =>
    (await execute<DeliveryResult>(second, "spool_delivery_status", { request: sent.request })).state === "accepted" ? true : undefined, 30_000, runtime.signal)
  assert.equal(await runtime.sql(`SELECT text IS NULL FROM deliveries WHERE id=${quote(sent.request)}`), "t")
  const unknown = await execute<{ error: { code: string } }>(second, "spool_send_message", { session: "ses_absent", text: "Hello" })
  assert.equal(unknown.error.code, "not_found")
  const ambiguousSend = await execute<{ error: { code: string; candidates: string[] } }>(second, "spool_send_message", { session: sharedID, text: "Hello" })
  assert.deepEqual(ambiguousSend.error.candidates.sort(), choices)
  pass("an agent on one machine messages an idle session on another: delivered once as a prompt naming its sender, answered by a real agent loop and acknowledged")

  const deliveryResults = await delivery.verify({
    first, second, execute, primary: primary.alias!, secondary: secondary.alias!,
    runAgent: () => agent(first, "general", "delivery"),
    restart: async () => {
      await second.stop()
      second = await host("opencode-second", secondary, delivery.url, false)
      await activate(second, clone)
      return second
    },
    pass,
  })
  for (const session of deliveryResults) assert.equal((await converged(second, secondary, session)).repository, repoKey)

  await first.client.debug.location.evict({ location: { directory: worktree } })
  await git(main, "worktree", "remove", "--force", worktree)
  await first.client.session.update({ sessionID: worktreeID, title: "Captured after synthetic worktree removal" })
  assert.equal((await converged(first, primary, worktreeID)).repository, repoKey)
  await first.client.session.remove({ sessionID: worktreeID })
  assert.ok((await findAll(first, { query: needle, repository: repoKey })).sessions.some((item) => item.session === worktreeReference))
  pass("deleted worktree retains captured repository identity; local session deletion retains archived retrieval evidence")

  const error = async (route: keyof typeof names, input: Record<string, JsonValue>, code: string) => {
    const result = await tool<{ error: { code: string; current_revision?: string } }>(first, route, input)
    assert.equal(result.error?.code, code, JSON.stringify(result))
    return result.error
  }
  await error("read", { cursor: staleCursor, start: 1 }, "malformed_request")
  await error("search", { session: reference, query: "\u0000" }, "malformed_request")
  await error("read", { session: `${primary.source_id}/ses_absent` }, "not_found")
  await first.client.session.update({ sessionID: sharedID, title: "Fresh synthetic revision after continuation was issued" })
  const changed = await converged(first, primary, sharedID)
  assert.notEqual(changed.revision, found.revision)
  assert.equal((await error("read", { cursor: staleCursor }, "session_changed")).current_revision, changed.revision)
  await error("search", { session: reference, revision: found.revision, query: needle }, "session_changed")
  pass("real plugin preserves malformed/not-found/session-changed errors and rejects stale evidence cursors")

  // Seed an original-only archive record for a machine without presence.
  const legacy: Source = JSON.parse(await runtime.admin("source", "add", "--label", "synthetic-legacy-only"))
  const transcript: SessionTransferData = await first.client.experimental.session.export({ sessionID: sharedID })
  const legacyID = "ses_retrieval_legacy"
  const response = await fetch(`${runtime.url}/v1/sync/sessions/${legacyID}/snapshot`, {
    method: "POST", signal: runtime.signal, headers: { authorization: `Bearer ${legacy.token}`, "content-type": "application/json" },
    body: JSON.stringify({ base_revision: null, format: "opencode.v2", upstream_version: "synthetic-legacy",
      collector_version: "synthetic-legacy", captured_at: new Date().toISOString(), info: { ...transcript.info, id: legacyID },
      message_order: transcript.messages.map((message) => message.id), upsert_messages: transcript.messages }),
  })
  assert.ok(response.ok, `Legacy fixture upload failed: ${response.status} ${await response.text()}`)
  const legacyRef = await runtime.sql(`SELECT session_ref('${legacy.source_id}', '${legacyID}')`)
  await waitFor("timeline projection of raw capture", async () => {
    const found = await tool<Found>(first, "find", { query: evidence })
    return found.sessions.find(item => item.session === legacyRef)
  }, 10_000, runtime.signal)
  assert.match((await tool<Read>(first, "read", { session: legacyRef })).messages[0]!.text, /durable WAL fencing/)
  assert.match((await tool<Searched>(first, "search", { session: legacyRef, query: needle })).matches[0]!.excerpt, /second ordinary match/)
  const offline = await execute<{ error: { code: string } }>(first, "spool_send_message", { session: `${legacy.source_id}/${legacyID}`, text: "Hello" })
  assert.equal(offline.error.code, "session_offline", "a machine that does not poll is offline")
  const offlineStart = await execute<{ error: { code: string } }>(first, "spool_start_session", { machine: legacy.source_id, text: "Hello" })
  assert.equal(offlineStart.error.code, "machine_offline")
  const coverage = (await tool<Found>(first, "find", {})).coverage
  assert.equal(coverage.total_sessions - coverage.indexed_sessions, 0)
  pass("legacy raw archives gain typed discovery and scoped reads from the captured JSON")

  delivery.stop()
  await runtime.stopServer()
  await error("read", { session: reference }, "reader_unavailable")
  pass("a stopped Blood server returns reader_unavailable rather than fabricated evidence")
  passed = true
} catch (error) {
  console.error(`Retrieval validation ${runtime.signal.aborted ? "interrupted" : "failed"}; synthetic logs retained in ${root}`)
  if (!runtime.signal.aborted) throw error
} finally {
  try {
    delivery.stop()
    stops = await Promise.allSettled(hosts.map((host) => host.stop()))
    await runtime.down()
  } finally { releaseSignals() }
}
for (const stop of stops) if (stop.status === "rejected") throw stop.reason
if (passed) await rm(root, { recursive: true, force: true })
if (passed) console.log(JSON.stringify({ result: "passed", cases, tool_calls: calls, synthetic_database: runtime.container, cleanup: "complete" }, null, 2))
