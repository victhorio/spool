import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { startAccess } from "./access"
import { RetrievalRuntime } from "./retrieval-fixture/runtime"
import type { Source } from "./stack"

type Artifact = {
  artifact_id: string
  title: string
  created_at: string
  updated_at: string
  matching_pages: { page_id: string; title: string }[]
  matching_attachments: { attachment_id: string; name: string }[]
  more_matching_pages?: true
  more_matching_attachments?: true
}
type ReaderArtifact = Artifact & {
  default_page: { page_id: string; type: string }
  source_label: string
  favorite: boolean
  shared_page?: { page_id: string; title: string }
}
type Listing<T> = { artifacts: T[]; next_cursor: string | null }

const root = await mkdtemp(path.join(tmpdir(), "al-"))
const stack = new RetrievalRuntime(root, path.resolve(import.meta.dir, ".."))
const releaseSignals = stack.handleSignals()
const owner = "25db117b-0727-46e4-874c-5b9a75a98292"
const grouped = "art_aaaaaaaaaaaa"
const titleOnly = "art_bbbbbbbbbbbb"
const fileOnly = "art_cccccccccccc"
const splitTerms = "art_dddddddddddd"
const empty = "art_eeeeeeeeeeee"
const expired = "art_ffffffffffff"
const updated = "2026-01-01 12:00:00.123456+00"
const id = (prefix: string, group: string, number: string) => `${prefix}_${group.repeat(11)}${number}`

async function seed() {
  await stack.sql(`
    INSERT INTO sources(id,label,token_hash) VALUES ('${owner}','Artifact fixture',decode(repeat('00',32),'hex'));
    INSERT INTO artifacts(id,source_id,title,published_at,updated_at)
    VALUES
      ('${grouped}','${owner}','Grouped notes',now(),'${updated}'),
      ('${titleOnly}','${owner}','Quartz cache title abcKdef',now(),'${updated}'),
      ('${fileOnly}','${owner}','File summary',now(),'${updated}'::timestamptz+interval '1 microsecond'),
      ('${splitTerms}','${owner}','Split terms',now(),'${updated}'),
      ('${empty}','${owner}','Hidden Quartz cache',NULL,'${updated}');
    INSERT INTO artifacts(id,source_id,title,created_at,updated_at,published_at,expired_at)
    VALUES ('${expired}','${owner}','Expired Quartz cache',now(),now(),now(),now());

    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,text_content,share_token)
    SELECT id,artifact_id,title,media_type,octet_length(body),body,share_token
    FROM (VALUES
      ('${id("page", "a", "a")}','${grouped}','Quartz plan','text/markdown','cache',NULL),
      ('${id("page", "a", "b")}','${grouped}','Quartz notes','text/plain','the CACHE and literal _ characters :: ...',gen_random_uuid()),
      ('${id("page", "a", "c")}','${grouped}','Verification','text/plain','Quartz cache abcKdef',NULL),
      ('${id("page", "a", "d")}','${grouped}','Evidence','text/plain','Quartz cache',gen_random_uuid()),
      ('${id("page", "b", "a")}','${titleOnly}','Summary','text/plain','Nothing relevant',NULL),
      ('${id("page", "c", "a")}','${fileOnly}','Notes','text/plain','100 percent only; literal X',NULL),
      ('${id("page", "d", "a")}','${splitTerms}','Quartz only','text/plain','First page',NULL),
      ('${id("page", "d", "b")}','${splitTerms}','Cache only','text/plain','Second page',NULL))
    AS data(id,artifact_id,title,media_type,body,share_token);
    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,binary_content)
    VALUES ('${id("page", "a", "e")}','${grouped}','Quartz Cache image','image/png',1,'a');

    INSERT INTO artifact_attachments(id,artifact_id,name,media_type,size,content)
    VALUES
      ('${id("att", "a", "a")}','${grouped}','quartz-cache-a.png','image/png',1,'a'),
      ('${id("att", "a", "b")}','${grouped}','quartz-cache-b.png','image/png',1,'a'),
      ('${id("att", "a", "c")}','${grouped}','quartz-cache-c.png','image/png',1,'a'),
      ('${id("att", "a", "d")}','${grouped}','quartz-cache-d.png','image/png',1,'a'),
      ('${id("att", "c", "a")}','${fileOnly}','Quartz_Café_Cache_abcKdef.png','image/png',1,'a'),
      ('${id("att", "e", "a")}','${empty}','quartz-cache-hidden.png','image/png',1,'a');
  `)
}

function ids(items: Artifact[]) { return items.map(item => item.artifact_id) }
function query(pairs: Record<string, string>) { return new URLSearchParams(pairs).toString() }

let access: Awaited<ReturnType<typeof startAccess>> | undefined
try {
  access = await startAccess()
  await stack.up(seed, access.env)
  const source: Source = JSON.parse(await stack.admin("source", "add", "--label", "Machine fixture"))
  const machine = { authorization: `Bearer ${source.token}` }
  const reader = { "cf-access-jwt-assertion": access.assertion }
  const signal = () => AbortSignal.any([stack.signal, AbortSignal.timeout(15_000)])
  async function request(route: string, headers: HeadersInit, status = 200, init: RequestInit = {}) {
    const res = await fetch(`${stack.url}${route}`, { ...init, headers, signal: signal() })
    const text = await res.text()
    assert.equal(res.status, status, `${route}: ${text}`)
    return text
  }
  async function find(pairs: Record<string, string> = {}) {
    return JSON.parse(await request(`/v1/artifacts?${query(pairs)}`, machine)) as Listing<Artifact>
  }
  async function browse(pairs: Record<string, string> = {}) {
    return JSON.parse(await request(`/api/artifacts?${query(pairs)}`, reader)) as Listing<ReaderArtifact>
  }
  async function favorite(artifact: string, value: boolean, status = 204) {
    return request(`/api/artifacts/${artifact}/favorite`, { ...reader, "content-type": "application/json" },
      status, { method: "PUT", body: JSON.stringify({ favorite: value }) })
  }

  await request("/api/artifacts", machine, 403)
  await request("/v1/artifacts", reader, 401)
  const recent = await find()
  assert.deepEqual(ids(recent.artifacts), [fileOnly, splitTerms, titleOnly, grouped])
  assert.ok(recent.artifacts.every(row => row.matching_pages.length === 0 && row.matching_attachments.length === 0))
  const hidden = JSON.parse(await request(`/v1/artifacts/${empty}`, machine))
  assert.deepEqual(hidden.pages, [])
  assert.equal(hidden.attachments[0].attachment_id, id("att", "e", "a"))

  const matched = await find({ query: " qUaRtZ  CACHE " })
  assert.deepEqual(ids(matched.artifacts), [fileOnly, titleOnly, grouped])
  const summary = matched.artifacts[2]!
  assert.deepEqual(summary.matching_pages.map(p => p.page_id), ["a", "b", "c"].map(suffix => id("page", "a", suffix)))
  assert.deepEqual(summary.matching_attachments.map(f => f.attachment_id), ["a", "b", "c"].map(suffix => id("att", "a", suffix)))
  assert.equal(summary.more_matching_pages, true)
  assert.equal(summary.more_matching_attachments, true)
  assert.equal(matched.artifacts[0]!.more_matching_attachments, undefined)
  assert.ok(!("favorite" in summary) && !("default_page" in summary) && !("source_label" in summary) && !("shared_page" in summary))
  assert.deepEqual(await find({ query: "qU cA" }), matched)
  assert.deepEqual(ids((await find({ query: "é" })).artifacts), [fileOnly])
  assert.deepEqual(ids((await find({ query: "CAFÉ" })).artifacts), [fileOnly])
  assert.deepEqual(ids((await find({ query: "É kDE" })).artifacts), [fileOnly])
  assert.deepEqual(ids((await find({ query: ":: ..." })).artifacts), [grouped])
  assert.deepEqual(ids((await find({ query: "_c" })).artifacts), [fileOnly])
  assert.deepEqual(ids((await find({ query: "literal _" })).artifacts), [grouped])
  assert.deepEqual(ids((await find({ query: "100%" })).artifacts), [])
  assert.deepEqual(ids((await find({ query: "kde" })).artifacts), [fileOnly, titleOnly, grouped])

  // PostgreSQL's trigram extraction can split a Unicode case variant in the C locale.
  const indexedSearch = `
    SELECT id FROM live_artifacts WHERE published_at IS NOT NULL AND lower(title COLLATE pg_c_utf8) LIKE '%kde%'
    UNION ALL
    SELECT id FROM artifact_pages WHERE lower((title || ' ' || coalesce(text_content,'')) COLLATE pg_c_utf8) LIKE '%kde%'
    UNION ALL
    SELECT id FROM artifact_attachments WHERE lower(name COLLATE pg_c_utf8) LIKE '%kde%'`
  // Check GIN eligibility without the cheaper B-tree scans on this tiny fixture.
  const plan = await stack.sql(`
    BEGIN;
    DROP INDEX artifacts_recent, artifacts_retention, artifacts_live_source;
    SET LOCAL enable_seqscan TO off;
    EXPLAIN (COSTS OFF) ${indexedSearch};
    ROLLBACK;`)
  for (const index of ["artifacts_title_search", "artifact_pages_search", "artifact_attachments_name_search"]) {
    assert.ok(plan.includes(`Bitmap Index Scan on ${index}`), plan)
  }
  const indexedMatches = await stack.sql(`SET enable_seqscan TO off; ${indexedSearch} ORDER BY id`)
  assert.deepEqual(indexedMatches.split("\n").slice(-3), [titleOnly, id("att", "c", "a"), id("page", "a", "c")])

  const filtered = (await browse({ view: "shared", kind: "image", q: "quartz cache" })).artifacts
  assert.deepEqual(ids(filtered), [grouped])
  assert.deepEqual(filtered[0]!.default_page, { page_id: id("page", "a", "a"), type: "text/markdown" })
  assert.deepEqual(filtered[0]!.matching_pages, [{ page_id: id("page", "a", "e"), title: "Quartz Cache image" }])
  assert.equal(filtered[0]!.more_matching_pages, undefined)
  assert.equal(filtered[0]!.source_label, "Artifact fixture")
  assert.deepEqual(filtered[0]!.shared_page, { page_id: id("page", "a", "b"), title: "Quartz notes" })
  assert.ok(!("has_public_link" in filtered[0]!))
  assert.ok(!JSON.stringify(filtered).includes("share_token"))
  assert.deepEqual((await browse({ view: "shared", kind: "image", q: "qu ca" })).artifacts, filtered)
  const [searchShared] = (await browse({ view: "shared", q: "verification" })).artifacts
  assert.deepEqual(searchShared?.matching_pages, [{ page_id: id("page", "a", "c"), title: "Verification" }])
  assert.deepEqual(searchShared.shared_page, filtered[0]!.shared_page)
  assert.deepEqual(ids((await browse({ view: "shared" })).artifacts), [grouped])

  await favorite(expired, true, 404)
  await request(`/api/artifacts/${expired}/open`, reader, 404, { method: "POST" })
  await favorite(grouped, true)
  await favorite(grouped, true)
  const [starred] = (await browse({ view: "favorites", q: "quartz" })).artifacts
  assert.equal(starred?.artifact_id, grouped)
  assert.equal(starred.favorite, true)
  assert.equal(starred.shared_page, undefined)
  assert.equal(starred.updated_at, summary.updated_at)
  await request(`/api/artifacts/${grouped}/open`, reader, 204, { method: "POST" })
  await favorite(grouped, false)
  assert.deepEqual((await browse({ view: "favorites" })).artifacts, [])
  assert.deepEqual(await find(), recent, "favorite and visits must not change Recent")
  assert.equal(await stack.sql(`SELECT (last_opened_at IS NOT NULL)::text FROM artifact_owner WHERE artifact_id='${grouped}'`), "true")
  await stack.sql(`UPDATE artifact_pages SET share_token=NULL WHERE artifact_id='${grouped}'`)
  assert.deepEqual((await browse({ view: "shared" })).artifacts, [])
  // Five pages already exist. Page 18 is shared and has a higher ID than page 19.
  await stack.sql(`
    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,text_content,share_token)
    SELECT 'page_aaaaaa'||translate(lpad((20-i)::text,6,'0'),'0123456789','abcdefghij'),
           '${grouped}','Extra page '||i,'text/plain',1,'x',CASE WHEN i>=13 THEN gen_random_uuid() END
    FROM generate_series(1,14) i ORDER BY i;
  `)
  const [shared] = (await browse({ view: "shared" })).artifacts
  assert.equal(shared?.artifact_id, grouped)
  assert.deepEqual(shared.shared_page, { page_id: "page_aaaaaaaaaaah", title: "Extra page 13" })
  await stack.sql(`DELETE FROM artifact_pages WHERE artifact_id='${grouped}' AND title LIKE 'Extra page %'`)

  const imageOnly = "art_hhhhhhhhhhhh"
  const irrelevant = "art_iiiiiiiiiiii"
  const lateFavorite = "art_222222222222"
  await stack.sql(`
    INSERT INTO artifacts(id,source_id,title,published_at,updated_at)
    VALUES ('${imageOnly}','${owner}','Quartz image',now(),'${updated}'),
           ('${irrelevant}','${owner}','Unrelated favorite',now(),'${updated}'),
           ('${lateFavorite}','${owner}','Quartz supplement',now(),'${updated}');
    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,binary_content)
    VALUES ('page_hhhhhhhhhhhh','${imageOnly}','Raster','image/png',1,'a');
    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,text_content)
    VALUES ('page_iiiiiiiiiiii','${irrelevant}','Plain text','text/plain',1,'a'),
           ('page_222222222222','${lateFavorite}','Plain text','text/plain',1,'a');
  `)
  for (const artifact of [imageOnly, irrelevant, lateFavorite, fileOnly, grouped]) await favorite(artifact, true)
  for (const q of ["qu", "quartz"]) {
    const readerPage = await browse({ view: "favorites", kind: "text", limit: "1", q })
    assert.deepEqual(ids(readerPage.artifacts), [fileOnly])
    assert.ok(readerPage.next_cursor)
    const readerMiddle = await browse({ cursor: readerPage.next_cursor })
    assert.deepEqual(ids(readerMiddle.artifacts), [grouped])
    assert.ok(readerMiddle.next_cursor)
    const readerLast = await browse({ cursor: readerMiddle.next_cursor })
    assert.deepEqual(ids(readerLast.artifacts), [lateFavorite])
    assert.equal(readerLast.next_cursor, null)
    await request(`/v1/artifacts?${query({ cursor: readerPage.next_cursor })}`, machine, 400)
  }
  for (const invalid of ["query=", "query=%00", "query=%FF", "limit=0", "limit=51", "query=test&query=other", "view=recent", "cursor=bogus",
    query({ query: "q".repeat(513) }), query({ query: Array(17).fill("q").join(" ") })]) {
    await request(`/v1/artifacts?${invalid}`, machine, 400)
  }
  for (const invalid of ["q=%FF", "view=public", "kind=attachment", "kind=", "limit=101"]) {
    await request(`/api/artifacts?${invalid}`, reader, 400)
  }

  const first = await find({ query: "quartz cache", limit: "2" })
  assert.deepEqual(ids(first.artifacts), [fileOnly, titleOnly])
  assert.ok(first.next_cursor)
  await request(`/v1/artifacts?${query({ cursor: first.next_cursor, limit: "2" })}`, machine, 400)
  await request(`/api/artifacts?${query({ cursor: first.next_cursor })}`, reader, 400)
  const forged = Buffer.from(first.next_cursor, "base64url")
  const timestampAt = forged.indexOf("2026-01-01T12:00:00.123456Z")
  assert.ok(timestampAt >= 0)
  forged.write("2026-01-01T12:00:00.1+23:59", timestampAt)
  const malformed = await request(`/v1/artifacts?${query({ cursor: forged.toString("base64url") })}`, machine, 400)
  assert.equal(JSON.parse(malformed).error.code, "malformed_request")
  await stack.sql(`
    DELETE FROM artifacts WHERE id='${titleOnly}';
    INSERT INTO artifacts(id,source_id,title,published_at,updated_at)
    VALUES ('art_gggggggggggg','${owner}','Quartz cache newest',now(),'${updated}'::timestamptz+interval '1 day');
    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,text_content)
    VALUES ('page_gggggggggggg','art_gggggggggggg','Summary','text/plain',1,'a');
  `)
  const last = await find({ cursor: first.next_cursor })
  assert.deepEqual(ids(last.artifacts), [grouped])
  assert.equal(last.next_cursor, null)

  await stack.sql(`
    CREATE TEMP TABLE budget_rows AS
    SELECT i,translate(lpad(i::text,11,'0'),'0123456789','abcdefghij') AS suffix FROM generate_series(1,24) i;
    INSERT INTO artifacts(id,source_id,title,published_at,updated_at)
    SELECT 'art_z'||suffix,'${owner}','budget '||repeat('"',249),now(),'${updated}'::timestamptz
    FROM budget_rows;
    INSERT INTO artifact_pages(id,artifact_id,title,media_type,size,text_content)
    SELECT 'page_'||suffix||chr(96+j),'art_z'||suffix,'budget '||repeat('"',248)||j::text,'text/plain',7,'budget!'
    FROM budget_rows CROSS JOIN generate_series(1,4) j;
    INSERT INTO artifact_attachments(id,artifact_id,name,media_type,size,content)
    SELECT 'att_'||suffix||chr(96+j),'art_z'||suffix,'budget-'||repeat('ä',122)||'x'||j::text||'.x','text/plain',1,'a'
    FROM budget_rows CROSS JOIN generate_series(1,4) j;
  `)
  const expected = await stack.sql("SELECT id FROM artifacts WHERE id LIKE 'art_z%' ORDER BY updated_at DESC,id DESC")
  const found: string[] = []
  let params = query({ query: "budget", limit: "50" })
  do {
    const body = await request(`/v1/artifacts?${params}`, machine)
    assert.ok(Buffer.byteLength(body) <= 21 * 1024, "machine result must fit its output budget")
    const listing = JSON.parse(body) as Listing<Artifact>
    assert.ok(listing.artifacts.length > 0)
    assert.ok(listing.artifacts.every(row =>
      row.matching_pages.length === 3 && row.matching_attachments.length === 3 &&
      row.more_matching_pages && row.more_matching_attachments))
    if (!found.length) assert.ok(listing.next_cursor, "byte budget must cause continuation before the row limit")
    found.push(...ids(listing.artifacts))
    params = listing.next_cursor ? query({ cursor: listing.next_cursor }) : ""
  } while (params && found.length <= 24)
  assert.equal(params, "")
  assert.deepEqual(found, expected.split("\n"))

  console.log("Artifact library: grouped matches, private projections, favorite/open, cursor stability and byte budget passed.")
} catch (error) {
  const log = await Bun.file(path.join(root, "serve.log")).text().catch(() => "")
  if (log) console.error(log)
  throw error
} finally {
  access?.stop()
  try { await stack.down() } finally {
    releaseSignals()
    await rm(root, { recursive: true, force: true })
  }
}
