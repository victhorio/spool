import assert from "node:assert/strict"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { waitFor } from "./command"
import { RetrievalRuntime } from "./retrieval-fixture/runtime"
import type { Source } from "./stack"

const repository = path.resolve(import.meta.dir, "..")
const root = await mkdtemp(path.join(tmpdir(), "am-"))
const stack = new RetrievalRuntime(root, repository)
const releaseSignals = stack.handleSignals()
const fixtureSource = "25db117b-0727-46e4-874c-5b9a75a98292"
const expired = "art_aaaaaaaaaaaa"
const protectedArtifacts = ["art_bbbbbbbbbbbb", "art_cccccccccccc", "art_dddddddddddd", "art_eeeeeeeeeeee"]

async function seed() {
  // Exercise the persistence seam without coupling this suite to the parser's syntax rules.
  const worker = path.join(root, "spool-artifact-worker")
  await writeFile(worker, `#!/bin/sh
IFS= read -r header
IFS= read -r names
[ "$names" != 'broken-worker' ] || exit 1
printf '%s' "$names"
`)
  await chmod(worker, 0o700)
  await stack.sql(`
    INSERT INTO sources(id,label,token_hash) VALUES ('${fixtureSource}','Retention fixtures',decode(repeat('00',32),'hex'));
    INSERT INTO artifacts(id,source_id,title,created_at,published_at)
    SELECT 'art_'||repeat(letter,12),'${fixtureSource}',letter,now()-interval '70 days',
      CASE WHEN letter<>'e' THEN now()-interval '70 days' END
    FROM unnest(ARRAY['a','b','c','d','e']) letter;
    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,text_content,share_token)
    SELECT 'page_'||repeat(letter,12),'art_'||repeat(letter,12),letter,'text/plain',1,letter,
      CASE WHEN letter='d' THEN gen_random_uuid() END
    FROM unnest(ARRAY['a','b','c','d']) letter;
    INSERT INTO artifact_owner(artifact_id,favorite,last_opened_at)
    VALUES ('${expired}',false,now()-interval '61 days'),
           ('${protectedArtifacts[0]}',true,NULL),('${protectedArtifacts[1]}',false,now()-interval '59 days');
    INSERT INTO artifact_previews(token_hash,page_id,revision,expires_at)
    VALUES ('\\x00','page_aaaaaaaaaaaa',1,now()+interval '1 hour'),
           ('\\x01','page_bbbbbbbbbbbb',1,now()-interval '1 hour'),
           ('\\x02','page_bbbbbbbbbbbb',1,now()+interval '1 hour');
    INSERT INTO artifact_attachments(id,artifact_id,name,media_type,size,content)
    VALUES ('att_aaaaaaaaaaaa','${expired}','old.txt','text/plain',1,'a');
    INSERT INTO artifact_page_attachment_refs(artifact_id,page_id,attachment_id)
    VALUES ('${expired}','page_aaaaaaaaaaaa','att_aaaaaaaaaaaa');
  `)
}

const json = (method: string, body: object): RequestInit => ({
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
})
const document = (method: string, body: BodyInit, type = "text/plain"): RequestInit => ({
  method, headers: { "content-type": type }, body,
})
function pageAdd(artifact: string, title: string) {
  return `/v1/artifacts/${artifact}/pages?${new URLSearchParams({ title })}`
}
function pagePath(id: string) {
  return `/v1/pages/${id}`
}

try {
  await stack.up(seed)
  const primary: Source = JSON.parse(await stack.admin("source", "add", "--label", "Artifact owner"))
  const secondary: Source = JSON.parse(await stack.admin("source", "add", "--label", "Artifact editor"))

  async function request(route: string, init: RequestInit = {}, token = primary.token) {
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${token}`)
    headers.set("spool-reader-url", stack.url)
    return fetch(`${stack.url}${route}`, { ...init, headers, signal: AbortSignal.any([stack.signal, AbortSignal.timeout(15_000)]) })
  }
  async function responseJson(route: string, status: number, init?: RequestInit, token?: string) {
    const res = await request(route, init, token)
    const text = await res.text()
    assert.equal(res.status, status, `${route}: ${text}`)
    return JSON.parse(text)
  }
  async function create(title: string, session?: string) {
    return (await responseJson(`/v1/artifacts${session ? `?session=${encodeURIComponent(session)}` : ""}`, 201,
      json("POST", { title }))).artifact_id as string
  }

  assert.equal((await request(`/v1/artifacts/${expired}`, {}, "invalid")).status, 401)
  const tombstone = await waitFor("retention removes aged content", async () => {
    const value = await responseJson(`/v1/artifacts/${expired}`, 200)
    return value.expired_at ? value : undefined
  })
  assert.deepEqual(tombstone.pages, [])
  assert.deepEqual(tombstone.attachments, [])
  assert.equal(await stack.sql(`SELECT
    (SELECT count(*) FROM artifact_previews WHERE page_id='page_aaaaaaaaaaaa'),
    (SELECT count(*) FROM artifact_owner WHERE artifact_id='${expired}')`), "0|0")
  assert.equal(await stack.sql(`SELECT encode(token_hash,'hex') FROM artifact_previews WHERE page_id='page_bbbbbbbbbbbb'`), "02")
  await responseJson(`/v1/artifacts/${expired}`, 404, json("PATCH", { title: "Cannot rename an expired artifact" }))
  await responseJson(pageAdd(expired, "Cannot republish"), 404, document("POST", "a"))
  await responseJson(`/v1/artifacts/${expired}/attachments`, 404, document("POST",
    '[{"name":"new.txt","type":"text/plain","size":1}]\na', "application/vnd.spool.attachment-batch"))
  await responseJson(pagePath("page_aaaaaaaaaaaa"), 404)
  await responseJson("/v1/attachments/att_aaaaaaaaaaaa/content", 404)
  for (const id of protectedArtifacts) assert.equal((await responseJson(`/v1/artifacts/${id}`, 200)).expired_at, null)
  assert.deepEqual(JSON.parse(await stack.admin("artifact", "purge", expired)), { id: expired, deleted: true })
  await responseJson(`/v1/artifacts/${expired}`, 404)

  const session = "ses_artifact_model_case"
  const artifact = await create("Draft", session)
  const artifactRoute = `/v1/artifacts/${artifact}`
  const initial = await responseJson(artifactRoute, 200)
  assert.match(initial.session, /^\d+\/\d+$/)
  assert.deepEqual(initial.pages, [])
  assert.deepEqual(initial.attachments, [])
  assert.equal(initial.url, `${stack.url}/artifacts/${artifact}`)
  const rename = await responseJson(artifactRoute, 200, json("PATCH", { title: "  Revised  " }), secondary.token)
  assert.deepEqual(rename, { artifact_id: artifact, title: "Revised", url: initial.url })
  await responseJson(artifactRoute, 400, json("PATCH", { title: "old write", expected_revision: "1" }))

  const first = await responseJson(pageAdd(artifact, "First"), 201, document("POST", "🧵 start and tail"))
  const firstRoute = pagePath(first.page_id)
  const plain = await responseJson(firstRoute, 200)
  assert.equal(plain.content, "🧵 start and tail")
  assert.equal(first.revision, "1")
  assert.equal(first.url, `${initial.url}/pages/${first.page_id}`)
  const duplicate = await responseJson(pageAdd(artifact, " First "), 409, document("POST", "conflict"))
  assert.deepEqual(duplicate.error, { code: "page_title_conflict", title: "First" })
  const second = await responseJson(pageAdd(artifact, "Second"), 201, document("POST", "proof"))
  await responseJson(firstRoute, 409, json("PATCH", { expected_revision: "1", title: "Second" }))
  await responseJson(firstRoute, 422, json("PATCH", {
    expected_revision: "1", title: "Aborted", edits: [{ old: "start", new: "gone" }, { old: "absent", new: "fail" }],
  }))
  const unchanged = await responseJson(firstRoute, 200)
  assert.equal(unchanged.revision, "1")
  assert.equal(unchanged.title, "First")
  assert.equal(unchanged.content, plain.content)
  const edited = await responseJson(firstRoute, 200, json("PATCH", {
    expected_revision: "1", title: "Edited", edits: [{ old: "start", new: "begin" }, { old: "begin and", new: "follow" }],
  }))
  assert.deepEqual(edited, { ...first, title: "Edited", revision: "2" })

  const writers = await Promise.all(["candidate A", "candidate B"].map(body =>
    request(`${firstRoute}?expected_revision=2`, document("PUT", body), secondary.token)))
  assert.deepEqual(writers.map(writer => writer.status).toSorted(), [200, 409])
  for (const writer of writers) {
    const body = await writer.json()
    if (writer.status === 409) assert.equal(body.error.current_revision, "3")
    else assert.equal(body.revision, "3")
  }
  const loser = await responseJson(firstRoute, 409, json("PATCH", { expected_revision: "2", delete: true }))
  assert.equal(loser.error.current_revision, "3")
  await responseJson(firstRoute, 400, json("PATCH", { expected_revision: "3", delete: true, title: "mixed" }))

  const arrivals = await Promise.all(["Third", "Fourth"].map(title => responseJson(pageAdd(artifact, title), 201, document("POST", title))))
  const ordered = (await responseJson(artifactRoute, 200)).pages.map((page: { page_id: string }) => page.page_id)
  assert.deepEqual(ordered.slice(0, 2), [first.page_id, second.page_id])
  assert.deepEqual(ordered.slice(2).toSorted(), arrivals.map(page => page.page_id).toSorted())
  const titleRacers = await Promise.all(["A", "B"].map(body => request(pageAdd(artifact, "Same"), document("POST", body))))
  assert.deepEqual(titleRacers.map(res => res.status).toSorted(), [201, 409])
  await Promise.all(titleRacers.map(res => res.text()))

  const largeText = "🧵".repeat(2049)
  const replacement = await responseJson(`${firstRoute}?expected_revision=3`, 200, document("PUT", largeText))
  assert.equal(replacement.revision, "4")
  assert.equal((await responseJson(firstRoute, 200)).content, null)
  await responseJson(`${firstRoute}/content?revision=3`, 409)
  const raw = await request(`${firstRoute}/content?revision=4`)
  assert.equal(raw.status, 200)
  assert.equal(raw.headers.get("content-type"), "application/octet-stream")
  assert.equal(await raw.text(), largeText)
  const image = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 128)
  for (const [body, type] of [[image.subarray(1), "image/png"], [image, "text/plain"], ["no\0text", "text/plain"]] as const) {
    const invalid = await responseJson(pageAdd(artifact, "Invalid"), 422, document("POST", body, type))
    assert.equal(invalid.error.code, "invalid_content")
  }
  const binary = await responseJson(pageAdd(artifact, "Raster"), 201, document("POST", image, "image/png"))
  const binaryRoute = pagePath(binary.page_id)
  assert.equal((await responseJson(binaryRoute, 200)).content, null)
  const raster = await request(`${binaryRoute}/content?revision=1`)
  assert.equal(raster.status, 200)
  assert.equal(raster.headers.get("spool-content-length"), String(image.length))
  assert.deepEqual(new Uint8Array(await raster.arrayBuffer()), image)

  const bind = await create("Bindings")
  const bindRoute = `/v1/artifacts/${bind}`
  const names = Array.from({ length: 65 }, (_, i) => `file-${i}.txt`)
  const contents = JSON.stringify(names)
  const page = await responseJson(pageAdd(bind, "Document"), 201, document("POST", contents, "text/html"))
  const boundRoute = pagePath(page.page_id)
  assert.equal((await responseJson(boundRoute, 200)).content, contents)
  // SQL fixture isolates A's write transactions from B's upload/transport code.
  await stack.sql(`
    INSERT INTO artifact_attachments(id,artifact_id,name,media_type,size,content)
    SELECT 'att_'||translate(lpad(i::text,12,'0'),'0123456789','abcdefghij'),
      '${bind}','file-'||i||'.txt','text/plain',1,'a'
    FROM generate_series(0,64) i;
    UPDATE artifact_pages SET share_token=gen_random_uuid() WHERE id='${page.page_id}';
  `)
  const stillUnbound = await responseJson(boundRoute, 200)
  assert.equal(stillUnbound.has_public_link, true)
  assert.deepEqual(stillUnbound.attachments, [])
  await responseJson(boundRoute, 200, json("PATCH", { expected_revision: "1", title: "Rename only" }))
  assert.deepEqual((await responseJson(boundRoute, 200)).attachments, [])
  await responseJson(`${boundRoute}?expected_revision=2`, 200, document("PUT", contents, "text/html"))
  const bound = await responseJson(boundRoute, 200)
  assert.equal(bound.content, null)
  assert.equal(bound.attachments.length, 64)
  assert.ok(bound.next_cursor)
  const remainingRoute = `${boundRoute}?cursor=${bound.next_cursor}`
  const remaining = await responseJson(remainingRoute, 200)
  assert.equal(remaining.content, null)
  assert.equal(remaining.revision, "3")
  assert.equal(remaining.next_cursor, null)
  assert.deepEqual([...bound.attachments, ...remaining.attachments].map(({ name }: { name: string }) => name).toSorted(), names.toSorted())
  // Known stale writes must return the revision even when the worker would fail.
  const stale = await responseJson(`${boundRoute}?expected_revision=2`, 409, document("PUT", "broken-worker", "text/html"))
  assert.equal(stale.error.current_revision, "3")
  // A failed worker for a current revision must leave the page and bindings intact.
  await responseJson(`${boundRoute}?expected_revision=3&title=Broken`, 503, document("PUT", "broken-worker", "text/html"))
  assert.deepEqual(await responseJson(boundRoute, 200), bound)
  await responseJson(boundRoute, 200, json("PATCH", { expected_revision: "3", title: "Change revision" }))
  await responseJson(remainingRoute, 409)
  await responseJson(boundRoute, 200, json("PATCH", { expected_revision: "4", delete: true }))
  await responseJson(boundRoute, 404)
  const empty = await responseJson(bindRoute, 200)
  assert.deepEqual(empty.pages, [])
  assert.equal(empty.attachments.length, 16)
  assert.ok(empty.next_cursor)
  await responseJson(`${artifactRoute}?cursor=${empty.next_cursor}`, 400)
  const republished = await responseJson(pageAdd(bind, "Republished"), 201, document("POST", ""))
  assert.equal((await responseJson(pagePath(republished.page_id), 200)).content, "")
  const appended = [republished.page_id]
  for (let i = 0; i < 17; i++) {
    const item = await responseJson(pageAdd(bind, `Append ${i}`), 201, document("POST", `${i}`))
    appended.push(item.page_id)
  }
  const fileNames: string[] = []
  const pageIds: string[] = []
  let cursor: string | null = null
  do {
    const slice = await responseJson(`${bindRoute}${cursor ? `?cursor=${cursor}` : ""}`, 200)
    fileNames.push(...slice.attachments.map(({ name }: { name: string }) => name))
    pageIds.push(...slice.pages.map(({ page_id }: { page_id: string }) => page_id))
    cursor = slice.next_cursor
  } while (cursor)
  assert.deepEqual(fileNames, names.toSorted())
  assert.deepEqual(pageIds, appended)
  await responseJson(firstRoute, 200, json("PATCH", { expected_revision: "4", delete: true }))
  assert.equal((await responseJson(artifactRoute, 200)).pages[0].page_id, second.page_id)

  const expiredSibling = "art_hhhhhhhhhhhh"
  await stack.sql(`INSERT INTO artifacts (id,source_id,session_id,title,expired_at)
    VALUES ('${expiredSibling}','${primary.source_id}','${session}','Expired sibling',now())`)
  await responseJson(`/v1/artifacts/${expiredSibling}`, 200)
  await stack.admin("session", "purge", primary.source_id, session)
  await responseJson(artifactRoute, 404)
  await responseJson(`/v1/artifacts/${expiredSibling}`, 404)
  await responseJson(pagePath(second.page_id), 404)
  const fromPurgedSession = await create("Another artifact", session)
  await responseJson(pageAdd(fromPurgedSession, "Published after session purge"), 201, document("POST", "a"))
  assert.equal((await responseJson(`/v1/artifacts/${fromPurgedSession}`, 200)).session, initial.session)
  await stack.admin("artifact", "purge", fromPurgedSession)
  await stack.admin("artifact", "purge", bind)
  assert.equal(await stack.sql(`SELECT count(*) FROM artifact_attachments WHERE artifact_id='${bind}'`), "0")

  const quota = await create("Quota fixture")
  const quotaPeer = await create("Other document, same owner")
  await stack.sql(`
    INSERT INTO artifact_attachments(id,artifact_id,name,media_type,size,content)
    SELECT 'att_'||translate(lpad(i::text,12,'0'),'0123456789','jkmnpqrstu'),
      '${quota}',i::text||'.txt','text/plain',33554432-(i=32)::int,repeat('a',33554432-(i=32)::int)::bytea
    FROM generate_series(1,32) i;
  `)
  const quotaResults = await Promise.all([quota, quotaPeer].map(id =>
    request(pageAdd(id, "Consumes final byte"), document("POST", "a"), secondary.token)))
  assert.deepEqual(quotaResults.map(res => res.status).toSorted(), [201, 413])
  for (const res of quotaResults) {
    const result = await res.json()
    if (res.status === 413) assert.equal(result.error.code, "artifact_quota_exceeded")
  }
  console.log("Artifact model: HTTP mutations, revisions, ordering, bound files, quota, retention and purge passed.")
} catch (error) {
  const log = await Bun.file(path.join(root, "serve.log")).text().catch(() => "")
  if (log) console.error(log)
  throw error
} finally {
  try { await stack.down() } finally {
    releaseSignals()
    await rm(root, { recursive: true, force: true })
  }
}
