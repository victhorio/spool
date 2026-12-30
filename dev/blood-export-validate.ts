import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { connect, type Socket } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { SQL } from "bun"
import { openArchive } from "../plugin/src/archive"
import { saveTranscript } from "../plugin/src/transcript"
import { verifyTranscript } from "../plugin/src/transcript-stream"
import { startAccess } from "./access"
import { activate, seed } from "./fixtures"
import { conversation, conversationLog } from "./antigravity"
import { testArchive } from "./archive"
import { command, waitFor } from "./command"
import { validateManagedDelivery } from "./managed-delivery"
import { validatePackagedArtifactShare } from "./packaged-artifact-share"
import { validateSessionRefs } from "./session-refs"
import { LocalStack } from "./stack"
import { buildDaemon } from "./spool-client"
import { decodeExport, largeTranscript } from "./transcript-fixture"

const [image] = process.argv.slice(2)
if (!image || process.argv.length !== 3) throw Error("Usage: bun dev/blood-export-validate.ts IMAGE")
await command(["docker", "image", "inspect", "--format", "{{.Id}}", image])
const local = path.resolve(import.meta.dir, "../.local")
await mkdir(local, { recursive: true })
const root = await mkdtemp(path.join(local, "blood-export-"))
await chmod(root, 0o755)
const stack = new LocalStack(root)
const releaseSignals = stack.handleSignals()
const exporters = new AbortController()
const exportSignal = AbortSignal.any([stack.signal, exporters.signal])
let pgEnv: Record<string, string>
let complete = false
let server: Bun.Subprocess | undefined
let daemon: Bun.Subprocess | undefined
let daemonRoot: string | undefined
let access: Awaited<ReturnType<typeof startAccess>> | undefined
let projectorServer: Bun.Subprocess | undefined
let tlsAccess: Awaited<ReturnType<typeof startAccess>> | undefined
const handoffContainers = new Set<string>()
const slowClients: Socket[] = []
const serverName = `${stack.project}-http`
const publicHost = "shared.example.invalid"
const publicOrigin = `https://${publicHost}`
const readerUrl = "https://reader.example.invalid"
const previewOrigin = "http://localhost:8099"

function freePort() {
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = listener.port!
  listener.stop(true)
  return port
}

function imageCommand(options: string[], env: Record<string, string>, args: string[] = []) {
  return ["docker", "run", "--rm", "--network", "host", ...options,
    "--mount", `type=bind,src=${root},dst=${root},readonly`,
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), image, ...args]
}

function bloodCommand(args: string[], env: Record<string, string>) {
  return imageCommand(["--entrypoint", "spool-archive"], env, args)
}

function runBlood(args: string[], env = pgEnv) {
  return Bun.spawn(bloodCommand(args, env), { stdout: "pipe", stderr: "pipe", signal: stack.signal })
}

function exportFromBlood(source: string, session: string, revision: string, env = pgEnv) {
  return Bun.spawn(bloodCommand(["export", source, session, revision], env), {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: exportSignal,
  })
}

async function verify(body: ReadableStream<Uint8Array>, session: string, revision: string) {
  const sha256 = createHash("sha256")
  return verifyTranscript(body, {
    update: bytes => { sha256.update(bytes) },
    hex: () => sha256.digest("hex"),
  }, { session, revision })
}

async function output(child: ReturnType<typeof exportFromBlood>) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ])
  return { stdout, stderr, code }
}

async function expectRejected(child: ReturnType<typeof exportFromBlood>, error: RegExp) {
  const result = await output(child)
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stderr, error)
  assert.doesNotMatch(result.stdout, /^{"end":/m)
}

async function holdDownload(origin: string, route: string, token: string) {
  const url = new URL(origin)
  const socket = connect({ host: url.hostname, port: Number(url.port) })
  slowClients.push(socket)
  const head = await new Promise<string>((resolve, reject) => {
    let prefix = ""
    socket.once("error", reject)
    socket.setTimeout(3000, () => reject(Error("Timed out reading export headers")))
    function read(chunk: Buffer) {
      prefix += chunk.toString()
      if (!prefix.includes("\r\n\r\n")) return
      socket.pause()
      socket.off("data", read)
      socket.setTimeout(0)
      resolve(prefix.split("\r\n\r\n", 1)[0]!)
    }
    socket.on("data", read)
    socket.write(`GET ${route} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${token}\r\n\r\n`)
  })
  assert.match(head, /^HTTP\/1\.1 200 /)
  return socket
}

function waitingUpload(origin: string, route: string, token: string, options: {
  method?: string; type?: string; size?: number
} = {}) {
  const url = new URL(origin)
  const { method = "POST", type = "application/json", size = 2 * 1024 * 1024 } = options
  const socket = connect({ host: url.hostname, port: Number(url.port) })
  slowClients.push(socket)
  const status = new Promise<number>((resolve, reject) => {
    socket.once("error", reject)
    socket.once("end", () => reject(Error("Upload connection ended before a response")))
    socket.setTimeout(3000, () => { socket.destroy(); reject(Error("Timed out awaiting upload admission")) })
    let prefix = ""
    socket.on("data", function receive(chunk: Buffer) {
      prefix += chunk.toString()
      if (!prefix.includes("\r\n\r\n")) return
      const line = /^HTTP\/1\.1 (\d{3}) /.exec(prefix)
      if (!line) { reject(Error("Malformed admission response")); return }
      socket.off("data", receive)
      socket.setTimeout(0)
      resolve(Number(line[1]))
    })
  })
  socket.write(`${method} ${route} HTTP/1.1\r\nHost: ${url.host}\r\nAuthorization: Bearer ${token}\r\nContent-Type: ${type}\r\nContent-Length: ${size}\r\nExpect: 100-continue\r\n\r\n`)
  return { socket, status }
}

try {
  const certificate = path.join(root, "server.crt")
  const key = path.join(root, "server.key")
  await command(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
    "-keyout", key, "-out", certificate])
  access = await startAccess()
  const override = path.join(root, "export.yaml")
  await Bun.write(override, `services:
  db:
    volumes:
      - ${JSON.stringify(`${certificate}:/fixtures/server.crt:ro`)}
      - ${JSON.stringify(`${key}:/fixtures/server.key:ro`)}
    entrypoint:
      - sh
      - -ec
      - |
        cp /fixtures/server.crt /tmp/spool-test.crt
        cp /fixtures/server.key /tmp/spool-test.key
        chown postgres:postgres /tmp/spool-test.crt /tmp/spool-test.key
        chmod 0600 /tmp/spool-test.key
        exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tmp/spool-test.crt -c ssl_key_file=/tmp/spool-test.key
  server:
    image: ${JSON.stringify(image)}
    environment:
      SPOOL_COMPRESS_DETAILS: "1"
      SPOOL_TIMELINE_WORKER: ""
`)
  await stack.compose("--file", override, "up", "--no-build", "--detach", "--wait", "db", "server")
  await stack.ready()
  const latestMigrations = "SELECT version,description FROM _sqlx_migrations WHERE version>=23 ORDER BY version"
  const expectedHistory = "23|steering\n24|managed resume\n25|artifact pages\n26|artifact discovery"
  assert.equal(await stack.sql(latestMigrations), expectedHistory)
  await stack.sql(`CREATE ROLE export_reader LOGIN PASSWORD 'local-export-only';
    GRANT CREATE ON SCHEMA public TO export_reader;
    GRANT SELECT ON _sqlx_migrations, archive_revision_state, artifact_page_attachments TO export_reader;
    GRANT SELECT, UPDATE ON live_artifacts TO export_reader;
    GRANT SELECT, INSERT ON session_refs TO export_reader;
    GRANT SELECT, INSERT ON delivery_instances, managed_sessions TO export_reader;
    GRANT UPDATE (instance, admitted) ON managed_sessions TO export_reader;
    GRANT USAGE ON SEQUENCE session_ref_number TO export_reader;
    GRANT UPDATE (epoch) ON archive_revision_state TO export_reader;
    GRANT SELECT, INSERT, UPDATE, DELETE ON sessions, messages, timeline_entries, sources,
      artifacts, artifact_owner, artifact_pages, artifact_attachments, artifact_page_attachment_refs,
      machine_presence, deliveries, device_logins, artifact_previews TO export_reader;`)
  assert.match(await stack.sql(`SELECT rolpassword FROM pg_authid WHERE rolname='export_reader'`), /^SCRAM-SHA-256\$/)
  const address = await stack.compose("port", "db", "5432")
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  const database = new URL(`postgresql://export_reader:local-export-only@${address}/spool`)
  database.hostname = "localhost"
  database.searchParams.set("hostaddr", "127.0.0.1")
  database.searchParams.set("sslmode", "verify-full")
  database.searchParams.set("sslrootcert", certificate)
  pgEnv = { DATABASE_URL: database.href, HOME: root }

  await stack.sql("CREATE DATABASE blood_migration")
  const migrationDb = new URL(database)
  migrationDb.username = "spool"
  migrationDb.password = "local-spool-only"
  migrationDb.pathname = "/blood_migration"
  function applyMigrations(epoch: string, extra: Record<string, string> = {}, offlineArtifactPages = false) {
    const args = offlineArtifactPages ? ["migrate", "--offline-artifact-pages"] : ["migrate"]
    return output(runBlood(args, { DATABASE_URL: migrationDb.href, SPOOL_REVISION_EPOCH: epoch, ...extra }))
  }
  // A restored archive can predate the registry. Neither the initial backfill
  // nor the repair of a historical parent may allocate from the backup's epoch.
  const migrations = path.resolve(import.meta.dir, "../server-blood/migrations")
  const legacy = path.join(root, "pre-refs")
  const prePages = path.join(root, "pre-pages")
  await mkdir(legacy)
  await mkdir(prePages)
  for (const file of await readdir(migrations)) {
    if (file.endsWith(".sql") && file < "0018") await copyFile(path.join(migrations, file), path.join(legacy, file))
    if (file.endsWith(".sql") && file < "0025") await copyFile(path.join(migrations, file), path.join(prePages, file))
  }
  const baseline = await applyMigrations("1", { SPOOL_MIGRATIONS_DIR: legacy })
  assert.equal(baseline.code, 0, baseline.stderr)
  const migrationSql = (sql: string) => stack.compose("exec", "--no-TTY", "db", "psql", "-U", "spool",
    "-d", "blood_migration", "-XAtq", "-v", "ON_ERROR_STOP=1", "-c", sql)
  const insertMigrationTombstone = `INSERT INTO expired_artifacts
    SELECT 'art_23456789abce','Expired','text/plain',1,0,id,'origin',
      '2023-01-01T00:00:00Z','2023-01-02T00:00:00Z','2023-01-03T00:00:00Z' FROM sources;`
  await migrationSql(`
    INSERT INTO sources (id,label,token_hash) VALUES (gen_random_uuid(),'legacy',sha256('fixture'));
    SET spool.archive_writer='1';
    SET spool.revision_epoch='1';
    INSERT INTO sessions (source_id,session_id,revision,format,info,info_sha256,upstream_version,collector_version,captured_at,parent_id)
      SELECT id,'child',next_archive_revision(0),'opencode.v2','{"parentID":"parent"}',
        sha256('{"parentID":"parent"}'),'fixture','fixture',now(),'' FROM sources;
    ${insertMigrationTombstone}
    INSERT INTO deliveries (id,source_id,session_id,sender_source_id,sender_session_id,kind,outcome)
      SELECT gen_random_uuid(),id,'start',id,'sender','start','accepted' FROM sources;`)
  assert.equal((await applyMigrations("0")).code, 1)
  assert.equal(await migrationSql("SELECT to_regclass('session_refs') IS NULL, max(version) FROM _sqlx_migrations"), "t|17")
  async function rejectDirectServe(epoch: string) {
    const direct = Bun.spawn(bloodCommand(["serve", "0"], { DATABASE_URL: migrationDb.href, SPOOL_REVISION_EPOCH: epoch }), {
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000),
    })
    await expectRejected(direct, /run migrate with the deployment's SPOOL_REVISION_EPOCH/)
  }
  for (const file of await readdir(migrations)) {
    if (file.endsWith(".sql") && file >= "0018" && file < "0024") await copyFile(path.join(migrations, file), path.join(legacy, file))
  }
  const older = await applyMigrations("3", { SPOOL_MIGRATIONS_DIR: legacy })
  assert.equal(older.code, 0, older.stderr)
  await rejectDirectServe("3")
  const legacyAgy = crypto.randomUUID()
  await migrationSql(`
    SET spool.archive_writer='1';
    SET spool.revision_epoch='3';
    INSERT INTO delivery_instances SELECT id,gen_random_uuid() FROM sources;
    INSERT INTO managed_sessions
      SELECT source_id,'${legacyAgy}',gen_random_uuid(),instance FROM delivery_instances
      UNION ALL SELECT source_id,gen_random_uuid()::text,gen_random_uuid(),instance FROM delivery_instances;
    INSERT INTO sessions (source_id,session_id,revision,format,info,info_sha256,upstream_version,collector_version,captured_at,parent_id)
      SELECT id,'${legacyAgy}',next_archive_revision(0),'antigravity.v1','{}',sha256('{}'),'fixture','fixture',now(),'' FROM sources;`)
  const migrated = await applyMigrations("3", { SPOOL_MIGRATIONS_DIR: prePages })
  assert.equal(migrated.code, 0, migrated.stderr)
  assert.equal(await migrationSql("SELECT max(version) FROM _sqlx_migrations"), "24")
  await rejectDirectServe("3")
  assert.equal(await migrationSql("SELECT session_id FROM managed_sessions WHERE admitted"), legacyAgy)
  const registry = `SELECT session_id,ref FROM session_refs ORDER BY session_id COLLATE "C"`
  const assigned = await migrationSql(registry)
  assert.deepEqual(assigned.split("\n").map(row => row.split("|")[0]), [legacyAgy, "child", "origin", "parent", "sender", "start"].sort())
  for (const row of assigned.split("\n")) {
    assert.match(row, /\|3\/[1-9]\d*$/)
    assert.equal(Number(row.split("/")[1]) % 11, 0)
  }
  async function rejectLegacyArtifacts() {
    const upgrade = await applyMigrations("4")
    assert.equal(upgrade.code, 1, upgrade.stderr)
    assert.match(upgrade.stderr, /"sqlstate":"P0001"/)
    assert.match(upgrade.stderr, /migration 25 failed/)
    assert.equal(await migrationSql("SELECT max(version) FROM _sqlx_migrations"), "24")
    assert.equal(await migrationSql("SELECT epoch FROM archive_revision_state"), "3")
  }
  // Verify the default refusal, then rehearse the packaged offline conversion.
  await rejectLegacyArtifacts()
  assert.equal(await migrationSql("SELECT id FROM expired_artifacts"), "art_23456789abce")
  await migrationSql(`
    DELETE FROM expired_artifacts;
    INSERT INTO artifacts (id,source_id,title,media_type,revision,size,text_content)
      SELECT 'art_23456789abcd',id,'Live','text/plain',1,4,'live' FROM sources;`)
  await rejectLegacyArtifacts()
  assert.equal(await migrationSql("SELECT id,text_content FROM artifacts"), "art_23456789abcd|live")
  await migrationSql(insertMigrationTombstone)
  const v1 = await applyMigrations("3", {}, true)
  assert.equal(v1.code, 0, v1.stderr)
  assert.equal(await migrationSql("SELECT artifact_id,id,title,text_content FROM artifact_pages"), "art_23456789abcd|page_23456789abcd|Live|live")
  assert.equal(await migrationSql("SELECT id,title,session_id FROM artifacts WHERE expired_at IS NOT NULL"), "art_23456789abce|Expired|origin")
  const repeated = await applyMigrations("3")
  assert.equal(repeated.code, 0, repeated.stderr)
  assert.equal(await migrationSql(latestMigrations), expectedHistory)
  assert.equal(await migrationSql(registry), assigned)
  const previousSchema = await applyMigrations("3", { SPOOL_MIGRATIONS_DIR: prePages })
  assert.equal(previousSchema.code, 1, previousSchema.stderr)
  assert.match(previousSchema.stderr, /migration files disagree with database history/)
  const staleEpoch = await applyMigrations("2")
  assert.equal(staleEpoch.code, 1)
  assert.match(staleEpoch.stderr, /older than this archive/)
  for (const epoch of ["2", "4"]) await rejectDirectServe(epoch)
  console.log("PASS fresh and pre-pages migration history, offline artifact conversion, managed resume, session references, and epoch fencing")
  await validateSessionRefs(address)
  console.log("PASS concurrent first claims, long captures and uploads, and rollback across an epoch change")

  const source = await stack.source("export-fixture")
  const archive = testArchive(stack.url, source.token)
  const session = "blood-export-fixture"
  const reference = `${source.source_id}/${session}`
  const original = '{ "id" : "original", "n": 1.0, "text": "\\u0000雪" }'
  const bodyOrder = ["original", ...Array.from({ length: 39 }, (_, index) => `raw-${index}`)]
  const rows = bodyOrder.slice(1).map(id => JSON.stringify({ id, type: "user", text: `Message ${id}` }))
  const info = JSON.stringify({ id: session, title: "Verified export", text: "a".repeat(16_343) + "🧵".repeat(80) })
  async function capture(
    upserts: string[], order: string[], base: string | null,
    messages?: { id: string; role: string; text: string; conversation: string; conversation_spans: number[][]; tools: string; tool_spans: number[][] }[],
  ) {
    const envelope = JSON.stringify({
      base_revision: base, format: "opencode.v2", upstream_version: "synthetic",
      collector_version: "synthetic", captured_at: "2023-01-01T10:30:30Z", message_order: order,
      ...(messages && { retrieval: { version: 1, repository: null, title: "Verified export", activity: 0, messages } }),
    })
    const body = `${envelope.slice(0, -1)},"info":${info},"upsert_messages":[${upserts.join(",")}]}`
    const response = await archive.fetch(`/v1/sync/sessions/${session}/snapshot`, {
      method: "POST", headers: { "content-type": "application/json" }, body, signal: stack.signal,
    })
    const accepted = await response.text()
    assert.equal(response.status, base ? 200 : 201, accepted)
    return JSON.parse(accepted).revision as string
  }

  const rawRevision = await capture([original, ...rows], bodyOrder, null)
  const rendering = `${"r".repeat(16_383)}📎${"r".repeat(5 * 1024 * 1024)}`
  const spans = Array.from({ length: 1050 }, (_, index) => [index, index + 1])
  const packedText = "packed rendering"
  const allIds = [...bodyOrder, "packed", "large"]
  const revision = await capture(
    ['{"id":"packed","type":"user"}', '{"id":"large","type":"assistant"}'], allIds, rawRevision, [
      { id: "packed", role: "user", text: packedText, conversation: packedText,
        conversation_spans: [[0, packedText.length]], tools: "", tool_spans: [] },
      { id: "large", role: "assistant", text: rendering, conversation: "r\n".repeat(1049) + "r",
        conversation_spans: spans, tools: "", tool_spans: [] },
    ],
  )
  assert.equal(await stack.sql("SELECT message_id FROM messages WHERE detail IS NOT NULL"), "packed")
  assert.equal(await stack.sql("SELECT count(*) FROM messages WHERE rendering_digest IS NOT NULL"), "2")

  const bloodExport = await output(exportFromBlood(source.source_id, session, revision))
  assert.equal(bloodExport.code, 0, bloodExport.stderr)
  const verifiedBlood = await verify(new Blob([bloodExport.stdout]).stream(), reference, revision)
  assert.equal(verifiedBlood.count, allIds.length)
  assert.equal(verifiedBlood.renderings_without_capture_digest, 0)
  const bloodRecords = decodeExport(bloodExport.stdout)
  assert.equal(bloodRecords[0].info, info)
  assert.equal(bloodRecords[1].original, original)
  assert.equal(bloodRecords.at(-2).rendering, rendering)
  assert.deepEqual(bloodRecords.at(-2).conversation_spans, spans)
  console.log("PASS the CLI export verifies exact originals, packed evidence, and chunked UTF-8 text and spans")

  const log = Bun.file(path.join(root, "blood-http.log"))
  const assets = path.join(root, "web")
  await mkdir(path.join(assets, "assets"), { recursive: true })
  await Bun.write(path.join(assets, "index.html"), '<!doctype html><script src="/assets/test.js"></script>')
  await Bun.write(path.join(assets, "assets/test.js"), 'console.log("archive fixture")')
  const ingressPort = freePort()
  const uploadOrigin = `http://127.0.0.1:${ingressPort}`
  const serverEnv = {
    ...pgEnv, ...access.env, PUBLIC_SHARE_ORIGIN: publicOrigin,
    PUBLIC_SHARE_READER_ORIGIN: readerUrl, SPOOL_COMPRESS_DETAILS: "1", ASSETS_DIR: assets, SPOOL_TIMELINE_WORKER: "",
    ARTIFACT_PREVIEW_ORIGIN: previewOrigin, ARTIFACT_READER_ORIGIN: readerUrl,
    PORT: `127.0.0.1:${ingressPort}`, SPOOL_INTERNAL_PORT: `${freePort()}`,
  }
  server = Bun.spawn(imageCommand(["--name", serverName, "--memory", "512m"], serverEnv), {
    stdin: "ignore", stdout: "ignore", stderr: log,
  })
  const origin = await waitFor("packaged ingress and Blood HTTP listener", async () => {
    const text = await log.text()
    assert.equal(server?.exitCode, null, text)
    const bound = text.match(/spool-archive listening on (127\.0\.0\.1:\d+)/)
    const health = await fetch(uploadOrigin + "/healthz", { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
    return bound && health?.ok ? `http://${bound[1]}` : undefined
  }, 10000, stack.signal)
  const candidate = testArchive(origin, source.token)
  const route = `/v1/transcript-export?${new URLSearchParams({ session: reference, revision })}`
  // Keep the Unix socket path under Darwin's limit even in a deep worktree.
  daemonRoot = await mkdtemp(path.join(tmpdir(), "be-"))
  const tokenFile = path.join(daemonRoot, "source.token")
  await writeFile(tokenFile, source.token, { mode: 0o600 })
  await Bun.write(path.join(daemonRoot, "config.json"), JSON.stringify({
    url: origin, tokenFile, opencode: path.join(daemonRoot, "opencode-unavailable"),
  }))
  const daemonLog = Bun.file(path.join(root, "blood-daemon.log"))
  const socket = path.join(daemonRoot, "spool.sock")
  daemon = Bun.spawn([await buildDaemon(), "daemon", daemonRoot], {
    cwd: daemonRoot, env: { HOME: daemonRoot, PATH: process.env.PATH, XDG_STATE_HOME: daemonRoot },
    stdin: "ignore", stdout: "ignore", stderr: daemonLog,
  })
  const localArchive = await waitFor("Spool daemon connected to Blood HTTP", async () => {
    assert.equal(daemon?.exitCode, null, await daemonLog.text())
    return openArchive(socket, stack.signal).catch(() => undefined)
  }, 5000, stack.signal)
  const download = path.join(root, "blood.ndjson")
  await stack.sql(`UPDATE sources SET last_seen_at=NULL WHERE id='${source.source_id}'`)
  const receipt = JSON.parse(await saveTranscript(localArchive, { session: reference, revision, path: download }, stack.signal, true))
  assert.equal(receipt.verified, true, JSON.stringify(receipt))
  assert.equal(await stack.sql(`SELECT last_seen_at IS NOT NULL FROM sources WHERE id='${source.source_id}'`), "t")
  assert.deepEqual(decodeExport(await Bun.file(download).text()).slice(0, -1), bloodRecords.slice(0, -1))
  const unauthorized = await fetch(origin + route, { signal: stack.signal })
  assert.equal(unauthorized.status, 401)
  assert.equal((await unauthorized.json()).error.code, "unauthorized")
  const duplicate = await candidate.fetch(route, { headers: { Authorization: `Bearer ${source.token}` } })
  assert.equal(duplicate.status, 401)
  const stale = await candidate.fetch(`/v1/transcript-export?${new URLSearchParams({ session: reference, revision: rawRevision })}`, {})
  assert.equal(stale.status, 409)
  assert.deepEqual((await stale.json()).error, { code: "session_changed", current_revision: revision })
  console.log("PASS the plugin verifies the authenticated HTTP export through the real daemon")

  const detailRoute = `/api/message-detail?${new URLSearchParams({
    source: source.source_id, session, revision, index: String(bodyOrder.length + 1),
  })}`
  const readerHeaders = { "cf-access-jwt-assertion": access.assertion }
  const page = await fetch(`${origin}/sessions/${reference}`, {
    headers: { ...readerHeaders, "sec-fetch-site": "cross-site" }, signal: stack.signal,
  })
  assert.equal(page.status, 200, await page.clone().text())
  assert.match(await page.text(), /assets\/test.js/)
  const script = `${origin}/assets/test.js`
  assert.equal((await fetch(script, { signal: stack.signal })).status, 403)
  assert.match(await (await fetch(script, { headers: readerHeaders, signal: stack.signal })).text(), /archive fixture/)
  const rawDetail = await fetch(origin + detailRoute, { headers: readerHeaders, signal: stack.signal })
  assert.equal(rawDetail.status, 200, await rawDetail.clone().text())
  assert.equal(rawDetail.headers.get("cache-control"), "no-store")
  assert.equal(rawDetail.headers.get("x-content-type-options"), "nosniff")
  assert.equal(await rawDetail.text(), '{"id":"packed","type":"user"}')
  const invalidAssertions = await Promise.all([
    access.issue({ exp: Math.floor(Date.now() / 1000) - 90 }),
    access.issue({ nbf: Math.floor(Date.now() / 1000) + 90 }),
    access.issue({ aud: "other-audience" }),
    access.issue({ iss: "https://other.example.invalid" }),
    access.issue({}, { alg: "PS256" }),
    access.issue({}, { kid: "unknown-key" }),
  ])
  const [head, claims, signature] = access.assertion.split(".")
  invalidAssertions.push(`${head}.${claims}.${signature![0] === "A" ? "B" : "A"}${signature!.slice(1)}`)
  for (const assertion of [undefined, ...invalidAssertions]) {
    const denied = await fetch(origin + detailRoute, {
      headers: assertion ? { "cf-access-jwt-assertion": assertion } : {},
      signal: stack.signal,
    })
    assert.equal(denied.status, 403)
    assert.equal((await denied.json()).error.code, "forbidden")
  }
  const crossSite = await fetch(origin + detailRoute, {
    headers: { ...readerHeaders, "sec-fetch-site": "cross-site" }, signal: stack.signal,
  })
  assert.equal(crossSite.status, 403)
  assert.equal((await crossSite.json()).error.code, "forbidden_origin")
  const browserExport = await fetch(origin + route.replace("/v1/", "/api/"), {
    headers: readerHeaders, signal: stack.signal,
  })
  assert.equal(browserExport.status, 200)
  assert.equal((await verify(browserExport.body!, reference, revision)).count, allIds.length)
  console.log("PASS browser reads verify Cloudflare Access signatures and claims at the origin")

  await stack.sql(`UPDATE timeline_entries SET role='user', agent='fixture',
    items='[{"kind":"speech","text":"Packed passage 雪","part":0}]', discovery_text='Packed passage 雪'
    WHERE message_id='packed'`)
  async function readJson(route: string) {
    const response = await fetch(origin + route, { headers: readerHeaders, signal: stack.signal })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  const sessionRoute = `/api/sessions/${source.source_id}/${encodeURIComponent(session)}`
  const rawPage = await readJson(`${sessionRoute}?limit=3`)
  const compact = rawPage.session
  assert.match(compact, /^0\/[1-9]\d*$/)
  const compactExport = await candidate.fetch(`/v1/transcript-export?${new URLSearchParams({ session: compact, revision })}`, {})
  assert.equal(compactExport.status, 200)
  assert.equal(await compactExport.text(), await Bun.file(download).text())
  assert(rawPage.earlier_cursor)
  assert.equal(rawPage.messages.at(-2).id, "packed")
  const previousPage = await readJson(`${sessionRoute}?limit=3&cursor=${rawPage.earlier_cursor}`)
  assert.equal(previousPage.messages.at(-1).id, "raw-37")
  const conversationPage = await readJson(`${sessionRoute}?view=conversation&limit=3`)
  assert.deepEqual(conversationPage.messages.at(-2).prose, [packedText])
  const anchored = await readJson(`${sessionRoute}?view=timeline&entry=packed&revision=${revision}&limit=1`)
  assert.equal(anchored.messages[0].timeline[0].text, "Packed passage 雪")
  assert(anchored.earlier_cursor)
  const earlier = await readJson(`${sessionRoute}?view=timeline&entry=raw-38&revision=${revision}&limit=1`)
  assert(earlier.later_cursor)
  const laterPage = await readJson(`${sessionRoute}?view=timeline&cursor=${earlier.later_cursor}`)
  assert.equal(laterPage.first_index, earlier.first_index + earlier.messages.length)
  assert.equal(laterPage.messages.at(-1).id, "large")
  const listing = await readJson("/api/sessions?q=Packed+passage")
  const passage = listing.sessions[0].hit.passage
  const fromPassage = await readJson(`${sessionRoute}?view=timeline&revision=${revision}&passage=${passage}`)
  assert.equal(fromPassage.anchor_passage.excerpt, "Packed passage 雪")
  assert.deepEqual(await readJson(`/api/sessions/${compact}?view=timeline&revision=${revision}&passage=${passage}`), fromPassage)
  console.log("PASS original, conversation and timeline reads preserve entry links, passage links and cursors")

  const laterSession = "reader-second-fixture"
  const accepted = await archive.fetch(`/v1/sync/sessions/${laterSession}/snapshot`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: stack.signal,
    body: JSON.stringify({
      base_revision: null, format: "opencode.v2", upstream_version: "synthetic", collector_version: "synthetic",
      captured_at: "2023-01-01T10:30:30Z", message_order: [], upsert_messages: [],
      info: { id: laterSession, title: "Reader snow", time: { updated: 100 }, location: { directory: "/雪/work" }, extra: "\0" },
    }),
  })
  assert.equal(accepted.status, 201, await accepted.text())
  await stack.sql(`UPDATE sessions SET archive_title=NULL, archive_activity=NULL WHERE session_id='${laterSession}'`)
  const newest = await readJson("/api/sessions?limit=1")
  assert.equal(newest.sessions[0].session_id, session)
  assert(newest.next_cursor)
  const oldest = await readJson(`/api/sessions?limit=1&cursor=${newest.next_cursor}`)
  assert.equal(oldest.sessions[0].session_id, laterSession)
  const legacyTitle = await readJson("/api/sessions?q=reader+snow")
  assert.deepEqual(legacyTitle.sessions.map((row: { session_id: string }) => row.session_id), [laterSession])
  console.log("PASS reader listings find legacy metadata and paginate without repeating sessions")

  const evidenceRoute = `/api/session-evidence?${new URLSearchParams({ session: reference, revision, q: "packed 雪" })}`
  const evidence = await readJson(evidenceRoute)
  assert.equal(evidence.matches[0].read_cursor, passage)
  async function readAgent(route: string, body: object) {
    const response = await candidate.fetch(`/v1/agent/${route}`, {
      method: "POST", headers: { "content-type": "application/json", "spool-reader-url": readerUrl },
      body: JSON.stringify(body), signal: stack.signal,
    })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  await stack.sql(`UPDATE sessions SET retrieval_title='Verified export' WHERE session_id='${session}'`)
  // Reference spelling is independent of the content projection. The stored
  // rendering and the timeline deliberately disagree on this message.
  const renderingQuery = { session: reference, revision, query: packedText }
  const legacySearch = await readAgent("search", renderingQuery)
  assert.equal(legacySearch.session, session)
  assert.equal(legacySearch.matches[0].index, bodyOrder.length + 1)
  const shortRendering = await readAgent("search?refs=short", renderingQuery)
  assert.equal(shortRendering.session, compact)
  assert.deepEqual(shortRendering.matches, [{
    ...legacySearch.matches[0], url: `${readerUrl}/sessions/${compact}#${bodyOrder.length + 1}`,
  }])
  await stack.sql(`UPDATE timeline_entries SET role='user', items='[{"kind":"speech","text":"Earlier packed passage 雪"}]',
    discovery_text='Earlier packed passage 雪' WHERE message_id='raw-38'`)
  const searchPage = await readAgent("search", { session: reference, revision, query: "packed 雪", timeline: true, limit: 1 })
  assert.equal(searchPage.matches[0].read_cursor, passage)
  const shortSearch = await readAgent("search?refs=short", { session: compact, revision, query: "packed 雪", timeline: true, limit: 1 })
  assert.equal(shortSearch.session, compact)
  assert.equal(shortSearch.matches[0].url, searchPage.matches[0].url.replace(`/sessions/${reference}?`, `/sessions/${compact}?`))
  assert.equal(shortSearch.matches[0].read_cursor, passage)
  assert.equal(shortSearch.next_cursor, searchPage.next_cursor)
  assert(searchPage.next_cursor)
  const searchNext = await readAgent("search?refs=short", { cursor: searchPage.next_cursor })
  assert.equal(searchNext.session, compact)
  assert.equal(searchNext.matches[0].entry, "raw-38")
  console.log("PASS scoped reader and agent searches preserve matches, coverage, links, and continuations")

  const packedRead = await readAgent("read", { cursor: legacySearch.matches[0].read_cursor })
  assert.equal(packedRead.messages[0].text, packedText)
  const shortRead = await readAgent("read?refs=short", { cursor: legacySearch.matches[0].read_cursor })
  assert.equal(shortRead.session, compact)
  assert.equal(shortRead.messages[0].text, packedText)
  assert.equal(shortRead.messages[0].url, shortRendering.matches[0].url)
  const hitRead = await readAgent("read", { cursor: passage })
  assert.equal(hitRead.messages[0].text, "Packed passage 雪")
  const typedRead = await readAgent("read", {
    session: reference, revision, timeline: true, entry: "packed", include_details: false,
  })
  assert.equal(typedRead.messages[0].text, "Packed passage 雪")
  const firstChunk = await readAgent("read", { session: reference, revision, timeline: true, entry: "large", include_details: true })
  assert(firstChunk.next_cursor)
  assert(firstChunk.messages[0].text.length > 16_000)
  const nextChunk = await readAgent("read", { cursor: firstChunk.next_cursor })
  assert(nextChunk.messages[0].offset_bytes > 16_000)
  console.log("PASS agent reads preserve packed evidence, stored passages, and bounded Unicode continuations")

  const discovered = await readAgent("discover", { limit: 1 })
  assert(discovered.next_cursor)
  const continued = await readAgent("discover", { cursor: discovered.next_cursor })
  assert.deepEqual(new Set([discovered.sessions[0].session, continued.sessions[0].session]),
    new Set([`${source.source_id}/${session}`, `${source.source_id}/${laterSession}`]))
  const matched = await readAgent("discover", { query: "packed 雪" })
  assert.equal(matched.sessions[0].match.read_cursor, passage)
  const absent = await readAgent("discover", { repository: "github.com/fixture/absent" })
  assert.deepEqual(absent.sessions, [])
  const inventory = await candidate.fetch("/v1/sync/sessions?limit=1", { signal: stack.signal })
  assert.equal(inventory.status, 200, await inventory.clone().text())
  const inventoryPage = await inventory.json()
  assert.deepEqual(inventoryPage.sessions, [{ session_id: session, revision, deleted: false }])
  const inventoryNext = await candidate.fetch(`/v1/sync/sessions?limit=1&cursor=${inventoryPage.next_cursor}`, { signal: stack.signal })
  assert.equal(inventoryNext.status, 200, await inventoryNext.clone().text())
  assert.equal((await inventoryNext.json()).sessions[0].session_id, laterSession)
  const fixtureManifest = await candidate.fetch(`/v1/sync/sessions/${session}/manifest`, { signal: stack.signal })
  assert.equal(fixtureManifest.status, 200, await fixtureManifest.clone().text())
  const manifestBody = await fixtureManifest.json()
  assert.equal(manifestBody.revision, revision)
  assert.equal(manifestBody.hashes.original, createHash("sha256").update(original).digest("hex"))
  console.log("PASS discovery scopes results and sync reads preserve cursors and exact message hashes")

  const writer = testArchive(uploadOrigin, source.token)
  async function jsonCall(endpoint: ReturnType<typeof testArchive>, url: string, body: object, method = "POST", status = 200) {
    const response = await endpoint.fetch(url, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" },
      signal: stack.signal })
    assert.equal(response.status, status, await response.clone().text())
    return response.json()
  }
  async function createArtifact(title: string, nativeSession?: string) {
    const suffix = nativeSession ? `?${new URLSearchParams({ session: nativeSession })}` : ""
    return (await jsonCall(writer, `/v1/artifacts${suffix}`, { title }, "POST", 201)).artifact_id as string
  }
  function addPagePath(artifact: string, title: string) {
    return `/v1/artifacts/${artifact}/pages?${new URLSearchParams({ title })}`
  }
  async function uploadPage(artifact: string, title: string, type: string, body: BodyInit) {
    const response = await writer.fetch(addPagePath(artifact, title), {
      method: "POST", headers: { "content-type": type }, body, signal: stack.signal,
    })
    assert.equal(response.status, 201, await response.clone().text())
    return (await response.json()).page_id as string
  }
  // The uploader supplies its native ID here, even if that ID looks like
  // another session's compact reference. Keep the two identities separate.
  const collision = await createArtifact("Native session reference", compact)
  const indexed = await writer.fetch(`/v1/artifacts/${collision}`, { signal: stack.signal })
  assert.equal(indexed.status, 200, await indexed.clone().text())
  const originArtifact = await indexed.json()
  assert.match(originArtifact.session, /^0\/[1-9]\d*$/)
  assert.notEqual(originArtifact.session, compact)
  assert.equal(originArtifact.session, await stack.sql(`SELECT session_ref('${source.source_id}','${compact}')`))

  async function readerCall(base: string, suffix: string, method = "GET", body?: object) {
    return fetch(base + suffix, { method, body: body && JSON.stringify(body), signal: stack.signal,
      headers: body ? { ...readerHeaders, "content-type": "application/json" } : readerHeaders })
  }

  const device = await jsonCall(candidate, "/v1/device/code", { alias: "blood-device" })
  const pending = await jsonCall(candidate, "/v1/device/token", { device_code: device.device_code }, "POST", 400)
  assert.equal(pending.error.code, "authorization_pending")
  const approval = await readerCall(origin, `/api/device/${device.user_code.toLowerCase()}/approve`, "POST")
  assert.equal(approval.status, 200, await approval.clone().text())
  assert.equal((await approval.json()).status, "approved")
  const credential = await jsonCall(candidate, "/v1/device/token", { device_code: device.device_code })
  assert.equal(credential.alias, "blood-device")
  const repeatedDevice = await jsonCall(candidate, "/v1/device/token", { device_code: device.device_code }, "POST", 400)
  assert.equal(repeatedDevice.error.code, "invalid_device_code")
  const machine = testArchive(origin, credential.token)
  assert.deepEqual(await jsonCall(machine, "/v1/sync/source", { alias: "blood-device" }, "PUT"), { alias: "blood-device" })
  await jsonCall(candidate, "/v1/sync/source", { alias: "export-machine" }, "PUT")
  const senderAlias = "export-machine"
  const recipient = await stack.source("other-delivery-fixture")
  const receiving = testArchive(origin, recipient.token)
  const emptyPoll = { running: [], starts_enabled: true, model_selection: true, outcomes: [] }
  const recipientPoll = jsonCall(receiving, "/v1/delivery/poll", emptyPoll)
  // Keep another request waiting while normal request workers handle enrollment and sends.
  const senderPoll = jsonCall(candidate, "/v1/delivery/poll", { ...emptyPoll, running: [session] })
  await waitFor("Blood machine presence", async () => {
    const found = await jsonCall(candidate, "/v1/delivery/machines", {})
    return found.machines.some((item: { online: boolean }) => item.online) &&
      (await stack.sql(`SELECT count(*) FROM machine_presence WHERE source_id IN ('${recipient.source_id}','${source.source_id}')`)) === "2"
      ? true : undefined
  }, 5000, stack.signal)
  const message = { id: Bun.randomUUIDv7(), from: "local-fixture", session: `${senderAlias}/${session}`, text: "Delivery 雪" }
  const queued = await jsonCall(receiving, "/v1/delivery/message", message)
  assert.deepEqual(queued, { request: message.id, state: "queued" })
  const offered = (await senderPoll).commands[0]
  assert.equal(offered.text, message.text)
  assert.match(offered.from.ref, /^0\/[1-9]\d*$/)
  assert.equal(offered.from.session, message.from)
  const start = { id: Bun.randomUUIDv7(), from: session, text: "Start 雪", machine: recipient.source_id, directory: "/fixture", model: "provider/example#fast" }
  const started = jsonCall(candidate, "/v1/delivery/start", start)
  const startedCommand = (await recipientPoll).commands[0]
  assert.equal(startedCommand.model, start.model)
  assert.equal(startedCommand.from.source, senderAlias)
  assert.equal(startedCommand.from.ref, compact)
  const ack = jsonCall(receiving, "/v1/delivery/poll", {
    ...emptyPoll, outcomes: [{ id: start.id, result: { state: "accepted" } }],
  })
  const startRef = (await started).session_ref
  assert.match(startRef, /^0\/[1-9]\d*$/)
  assert.deepEqual(await started, { request: start.id, state: "accepted", session: `${recipient.source_id}/${startedCommand.session}`, session_ref: startRef })
  assert.deepEqual(await jsonCall(archive, "/v1/delivery/start", start), await started)
  assert.deepEqual(await jsonCall(testArchive(stack.url, recipient.token), "/v1/delivery/message", message), queued)
  const owner = { session: startRef, text: "Owner follow-up through the source API" }
  for (const [route, headers, expected] of [
    ["/v1/delivery/owner", {}, 401],
    ["/v1/delivery/owner", readerHeaders, 401],
    ["/v1/delivery/owner", { authorization: "Bearer invalid-fixture-token" }, 401],
    ["/api/messages", {}, 403],
    ["/api/messages", { authorization: `Bearer ${credential.token}` }, 403],
  ] as const) {
    const response = await fetch(origin + route, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(owner), signal: stack.signal,
    })
    assert.equal(response.status, expected, route)
    await response.body?.cancel()
  }
  await jsonCall(machine, "/v1/delivery/message", { ...owner, id: Bun.randomUUIDv7() }, "POST", 400)
  await jsonCall(machine, "/v1/delivery/owner", { ...owner, from: session }, "POST", 400)
  const ownerReceipt = await jsonCall(machine, "/v1/delivery/owner", owner)
  assert.equal(ownerReceipt.status, "idle")
  const { commands: ownerCommands } = await ack
  assert.equal(ownerCommands.length, 1)
  const ownerCommand = ownerCommands[0]
  assert.equal(ownerCommand.kind, "message")
  assert.equal(ownerCommand.session, startedCommand.session)
  assert.equal(ownerCommand.id, ownerReceipt.id)
  assert.equal(ownerCommand.text, owner.text)
  assert.equal(ownerCommand.from, null)

  const readerPoll = jsonCall(receiving, "/v1/delivery/poll", {
    ...emptyPoll, outcomes: [{ id: ownerCommand.id, result: { state: "accepted" } }],
  })
  const followup = await readerCall(origin, "/api/messages", "POST", { session: startRef, text: "Owner follow-up through the reader" })
  assert.equal(followup.status, 200, await followup.clone().text())
  const readerReceipt = await followup.json()
  assert.equal(readerReceipt.status, ownerReceipt.status)
  assert.deepEqual((await readerPoll).commands.map(({ id, text, from }: { id: string; text: string; from: unknown }) => ({ id, text, from })),
    [{ id: readerReceipt.id, text: "Owner follow-up through the reader", from: null }])
  console.log("PASS device enrollment, delivery replay, and separately authenticated owner messages")

  await validateManagedDelivery(origin, await stack.source("routing-opencode"), await stack.source("routing-antigravity"),
    stack.signal, statement => stack.sql(statement), async reference => {
      const page = await readerCall(origin, `/api/sessions/${reference}`)
      assert.equal(page.status, 200, await page.clone().text())
      return (await page.json()).status
    })
  console.log("PASS managed Antigravity routes replies before capture and separate registration from acceptance")

  const capturePath = "/v1/sync/sessions/writer-fixture/snapshot"
  const invalidToken = await stack.source("revoked-upload-fixture")
  await stack.sql(`UPDATE sources SET revoked_at=now() WHERE id='${invalidToken.source_id}'`)
  const deniedUpload = waitingUpload(uploadOrigin, capturePath, invalidToken.token)
  assert.equal(await deniedUpload.status, 401)
  deniedUpload.socket.destroy()
  const firstUpload = waitingUpload(uploadOrigin, capturePath, source.token)
  const secondUpload = waitingUpload(uploadOrigin, capturePath, source.token)
  assert.deepEqual(await Promise.all([firstUpload.status, secondUpload.status]), [100, 100])
  const refusedUpload = waitingUpload(uploadOrigin, capturePath, source.token)
  assert.equal(await refusedUpload.status, 503)
  refusedUpload.socket.destroy()
  firstUpload.socket.destroy()
  secondUpload.socket.destroy()
  console.log("PASS ingress checks token revocation and upload capacity before accepting a snapshot body")

  const documentId = await createArtifact("Packaged artifact transfers")
  const batchType = "application/vnd.spool.attachment-batch"
  const attachmentPath = `/v1/artifacts/${documentId}/attachments`
  const pagePath = addPagePath(documentId, "Image")
  const transfers = [[pagePath, "image/png"], [attachmentPath, batchType]] as const
  async function expectAdmission(path: string, token: string, status: number, size: number, type: string) {
    const upload = waitingUpload(uploadOrigin, path, token, { type, size })
    try {
      assert.equal(await upload.status, status, path)
    } finally {
      upload.socket.destroy()
    }
  }
  const smallBody = 1024 * 1024
  for (const [path, type] of transfers) {
    await expectAdmission(path, invalidToken.token, 401, smallBody + 1, type)
    await expectAdmission(path, source.token, 413, 32 * smallBody + 1, type)
  }
  // These clients send headers only. A 100 on a denial would tell them to send
  // the body even if Nginx subsequently discarded it without proxying it.
  const held = transfers.map(([path, type]) => waitingUpload(uploadOrigin, path, source.token, { type, size: smallBody + 1 }))
  try {
    assert.deepEqual(await Promise.all(held.map(upload => upload.status)), [100, 100])
    for (const [path, type] of transfers) {
      await expectAdmission(path, source.token, 503, smallBody + 1, type)
      await expectAdmission(path, source.token, 100, smallBody, type)
    }
  } finally {
    for (const upload of held) upload.socket.destroy()
  }
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)
  const largeImage = new Uint8Array(smallBody + 1)
  largeImage.set(png)
  largeImage[largeImage.length - 1] = 42
  const largeImageId = await uploadPage(documentId, "Image", "image/png", largeImage)
  const rejectedReplacement = waitingUpload(uploadOrigin, `/v1/pages/${largeImageId}?expected_revision=1`, invalidToken.token, {
    method: "PUT", type: "image/png", size: largeImage.length,
  })
  assert.equal(await rejectedReplacement.status, 401)
  rejectedReplacement.socket.destroy()
  const attachments = await writer.fetch(attachmentPath, {
    method: "POST", headers: { "content-type": batchType },
    body: new Blob([JSON.stringify([{ name: "image.png", type: "image/png", size: largeImage.length }]) + "\n", largeImage]),
    signal: stack.signal,
  })
  assert.equal(attachments.status, 201, await attachments.clone().text())
  const { attachments: [{ attachment_id: imageAttachment }] } = await attachments.json()
  const attachment = await writer.fetch(`/v1/attachments/${imageAttachment}/content`, { signal: stack.signal })
  assert.equal(attachment.status, 200)
  assert.deepEqual(new Uint8Array(await attachment.arrayBuffer()), largeImage)
  console.log("PASS packaged ingress rejects revoked and oversized page and attachment uploads before 100 Continue, enforces a shared budget, and serves completed transfers")
  await validatePackagedArtifactShare(stack, address, {
    ingress: uploadOrigin, shareOrigin: publicOrigin, previewOrigin, readerOrigin: readerUrl,
    readerHeaders, source, manifestPath: `/v1/sync/sessions/${session}/manifest`, artifact: documentId,
    image: { attachmentId: imageAttachment, bytes: largeImage },
  })
  const writerId = "writer-fixture"
  const writerInfo = `{ "id": "${writerId}", "title": "Writer 雪", "extra":"\\u0000" }`
  const firstOriginal = '{ "id": "a", "type": "user", "text":"verbatim 雪" }'
  const secondOriginal = '{"id":"b","type":"assistant","number":1.0}'
  const captured = (init: { base: string | null; order: string[]; upserts: string[]; retrieval?: object; format?: string; rewinds?: string[] }) => {
    const head = JSON.stringify({
      base_revision: init.base, format: init.format ?? "opencode.v2", upstream_version: "synthetic",
      collector_version: "synthetic", captured_at: "2024-01-01T10:00:00Z", message_order: init.order,
      ...(init.retrieval && { retrieval: init.retrieval }),
      ...(init.rewinds && { rewinds: init.rewinds }),
    })
    return writer.fetch(capturePath, {
      method: "POST", headers: { "content-type": "application/json" }, signal: stack.signal,
      body: `${head.slice(0, -1)},"info":${writerInfo},"upsert_messages":[${init.upserts.join(",")}]}`
    })
  }
  const firstCapture = await captured({
    base: null, order: ["a", "b"], upserts: [firstOriginal, secondOriginal],
    retrieval: { version: 1, repository: null, title: "Writer 雪", activity: 0, messages: [
      { id: "a", role: "user", text: "literal 雪", conversation: "literal 雪", tools: "",
        conversation_spans: [[0, Buffer.byteLength("literal 雪")]], tool_spans: [] },
      { id: "b", role: "assistant", text: "answer", conversation: "answer", tools: "",
        conversation_spans: [[0, 6]], tool_spans: [] },
    ] },
  })
  assert.equal(firstCapture.status, 201, await firstCapture.clone().text())
  const firstSaved = await firstCapture.json()
  assert.equal(firstSaved.changed, true)
  const reorder = await captured({ base: firstSaved.revision, order: ["b", "a"], upserts: [] })
  assert.equal(reorder.status, 200, await reorder.clone().text())
  const saved = await reorder.json()
  assert.equal(saved.changed, true)
  const failed = await captured({ base: saved.revision, order: ["unknown"], upserts: [] })
  assert.equal(failed.status, 422, await failed.clone().text())
  const conflict = await captured({ base: firstSaved.revision, order: ["a"], upserts: [] })
  assert.equal(conflict.status, 409, await conflict.clone().text())
  assert.equal((await conflict.json()).error.current_revision, saved.revision)
  const written = await archive.fetch(`/v1/transcript-export?${new URLSearchParams({
    session: `${source.source_id}/${writerId}`, revision: saved.revision,
  })}`, { signal: stack.signal })
  assert.equal(written.status, 200, await written.clone().text())
  const records = decodeExport(await written.text())
  assert.deepEqual(records.slice(1, -1).map(record => record.original), [secondOriginal, firstOriginal])
  assert.deepEqual(records.slice(1, -1).map(record => record.rendering), ["answer", "literal 雪"])
  assert.equal(records[0].info, writerInfo)
  assert.equal(await stack.sql(`SELECT count(*) FROM messages WHERE session_id='${writerId}' AND detail IS NOT NULL`), "2")
  console.log("PASS Blood snapshot writes preserve original bytes and packed renderings, with atomic reorder and conflict handling")

  const races = await Promise.all([
    captured({ base: saved.revision, order: ["a", "b"], upserts: [] }),
    captured({ base: saved.revision, order: ["a", "b"], upserts: [] }),
  ])
  assert.deepEqual(races.map(response => response.status).sort(), [200, 409])
  for (const response of races) await response.text()
  const lock = new SQL(`postgres://spool:local-spool-only@${address}/spool`)
  try {
    // Occupy both expensive workers with writes blocked on one session row.
    const blocked = await lock.begin(async tx => {
      await tx`SELECT revision FROM sessions WHERE source_id=${source.source_id} AND session_id=${writerId} FOR UPDATE`
      const current = await writer.fetch(`/v1/sync/sessions/${writerId}/manifest`, { signal: stack.signal })
      const pin = (await current.json()).revision as string
      const pending = [captured({ base: pin, order: ["a", "b"], upserts: [] }),
        captured({ base: pin, order: ["a", "b"], upserts: [] })]
      try {
        await waitFor("two writes waiting on the session lock", async () => {
          return (await stack.sql(`SELECT count(*) FROM pg_stat_activity WHERE application_name='spool_blood_export'
            AND wait_event_type='Lock' AND query LIKE '%FROM sessions WHERE source_id=$1::uuid AND session_id=$2 FOR UPDATE%'`)) === "2" || undefined
        }, 3500, stack.signal)
        const short = { signal: AbortSignal.timeout(1200) }
        assert.equal((await fetch(uploadOrigin + "/healthz", short)).status, 200)
        assert.equal((await writer.fetch(`/v1/sync/sessions/${writerId}/manifest`, short)).status, 200)
        assert.equal((await fetch(origin + "/_spool/admit", {
          ...short, headers: { authorization: `Bearer ${source.token}` },
        })).status, 204)
      } catch (error) {
        void Promise.allSettled(pending)
        throw error
      }
      return { pending }
    })
    assert.deepEqual((await Promise.all(blocked.pending)).map(response => response.status).sort(), [200, 409])
  } finally {
    await lock.close()
  }
  console.log("PASS health, upload admission and manifests respond while both snapshot workers are blocked")
  const big = largeTranscript("blood-near-limit")
  assert(Buffer.byteLength(big.body) > 62 * 1024 * 1024)
  const nearLimit = await writer.fetch("/v1/sync/sessions/blood-near-limit/snapshot", {
    method: "POST", headers: { "content-type": "application/json" }, body: big.body, signal: stack.signal,
  })
  assert.equal(nearLimit.status, 201, await nearLimit.clone().text())
  const bigRevision = (await nearLimit.json()).revision
  const bigReference = `${source.source_id}/blood-near-limit`
  const bigExport = await writer.fetch(`/v1/transcript-export?session=${encodeURIComponent(bigReference)}&revision=${bigRevision}`, { signal: stack.signal })
  assert.equal(bigExport.status, 200, await bigExport.clone().text())
  assert(bigExport.body)
  assert.equal((await verify(bigExport.body, `${source.source_id}/blood-near-limit`, bigRevision)).count, 1)
  console.log("PASS concurrent snapshot writes serialize and an upload near 64 MiB exports verifiable evidence")

  const agy = await stack.source("blood-antigravity")
  const machineSource = await stack.source("blood-capture-daemon")
  const agyToken = path.join(root, "agy.token")
  await writeFile(agyToken, agy.token, { mode: 0o600 })
  const captureHost = await stack.openCode("capture", machineSource, uploadOrigin, { tokenFile: agyToken, sourceAlias: "blood-agy" })
  const agyRoot = path.join(captureHost.root, "home/.gemini/antigravity-cli")
  const agyFile = path.join(agyRoot, "brain", conversation, ".system_generated/logs/transcript_full.jsonl")
  await mkdir(path.dirname(agyFile), { recursive: true })
  await Bun.write(agyFile, conversationLog)
  await Bun.write(path.join(agyRoot, "history.jsonl"),
    JSON.stringify({ conversationId: conversation, workspace: path.join(captureHost.root, "project-b") }) + "\n")
  await activate(captureHost)
  const captureID = "ses_blood_daemon_capture"
  await seed(captureHost, captureID)
  await waitFor("OpenCode daemon capture", async () => await stack.sql(
    `SELECT count(*) FROM messages WHERE source_id='${machineSource.source_id}' AND session_id='${captureID}'`,
  ) === "3" ? true : undefined, 30000, stack.signal)
  await captureHost.client.session.command({ sessionID: captureID, name: "spool-repair", text: "" })
  await waitFor("Antigravity daemon capture", async () => await stack.sql(
    `SELECT count(*) FROM messages WHERE source_id='${agy.source_id}' AND session_id='${conversation}'`,
  ) === "3" ? true : undefined, 15000, stack.signal)
  assert.equal(await stack.sql(`SELECT format FROM sessions WHERE source_id='${agy.source_id}' AND session_id='${conversation}'`), "antigravity.v1")
  await waitFor("Antigravity polls through ingress without advertising independently captured sessions", async () =>
    await stack.sql(`SELECT starts_enabled AND cardinality(managed)=0 FROM machine_presence WHERE source_id='${agy.source_id}'`)
      === "t" || undefined, 15_000, stack.signal)
  await captureHost.stop()
  const rewindId = "blood-antigravity-rewind"
  const rewindPath = `/v1/sync/sessions/${rewindId}/snapshot`
  const sendRewind = (base: string | null, order: string[], originals: string[], rewinds: string[] = []) => writer.fetch(rewindPath, {
    method: "POST", headers: { "content-type": "application/json" }, signal: stack.signal,
    body: `${JSON.stringify({
      base_revision: base, format: "antigravity.v1", upstream_version: "synthetic", collector_version: "synthetic",
      captured_at: "2024-01-01T10:00:00Z", info: { id: rewindId }, message_order: order, rewinds,
    }).slice(0, -1)},"upsert_messages":[${originals.join(",")}]}`
  })
  const extraIds = Array.from({ length: 24 }, (_, index) => `prefix-${index}`)
  const prefixOrder = ["a", "b", ...extraIds]
  const prefixOriginals = extraIds.map(id => JSON.stringify({ id, type: "assistant", text: `Turn ${id}` }))
  const agyFirst = await sendRewind(null, prefixOrder, [firstOriginal, secondOriginal, ...prefixOriginals])
  assert.equal(agyFirst.status, 201, await agyFirst.clone().text())
  const agyRevision = (await agyFirst.json()).revision
  const agyRetry = await sendRewind(agyRevision, prefixOrder, [
    '{"text":"verbatim 雪","type":"user","id":"a"}',
    ...extraIds.map(id => JSON.stringify({ text: `Turn ${id}`, type: "assistant", id })),
  ])
  assert.equal(agyRetry.status, 200, await agyRetry.clone().text())
  const retrySaved = await agyRetry.json()
  assert.equal(retrySaved.changed, false)
  assert.equal(await stack.sql(`SELECT payload::text FROM messages WHERE session_id='${rewindId}' AND message_id='${extraIds.at(-1)}'`),
    prefixOriginals.at(-1))
  const replacement = '{"id":"a","type":"user","text":"Edited user turn"}'
  const unannounced = await sendRewind(retrySaved.revision, ["a"], [replacement])
  assert.equal(unannounced.status, 422)
  const agyRewind = await sendRewind(retrySaved.revision, ["a"], [replacement], ["a"])
  assert.equal(agyRewind.status, 200, await agyRewind.clone().text())
  assert.equal((await agyRewind.json()).changed, true)
  assert.equal(await stack.sql(`SELECT payload::text FROM messages WHERE session_id='${rewindId}'`), replacement)
  console.log("PASS the installed daemon captures OpenCode and Antigravity through ingress; Antigravity retries and rewinds preserve evidence")

  const firstSlow = await holdDownload(origin, route, source.token)
  const secondSlow = await holdDownload(origin, route, source.token)
  const busy = await candidate.fetch(route, {})
  assert.equal(busy.status, 503)
  assert.equal((await busy.json()).error.code, "export_busy")
  assert.equal((await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(1500) })).status, 200)
  assert.equal((await candidate.fetch(`/v1/sync/sessions/${writerId}/manifest`, { signal: AbortSignal.timeout(1500) })).status, 200)
  for (const path of ["/api/sessions?limit=1", `${sessionRoute}?view=timeline&limit=1`]) {
    assert.equal((await fetch(origin + path, { headers: readerHeaders, signal: AbortSignal.timeout(1500) })).status, 200)
  }
  const largeDetail = await fetch(`${origin}/api/message-detail?${new URLSearchParams({
    source: source.source_id, session: "blood-near-limit", revision: bigRevision, index: "1",
  })}`, { headers: readerHeaders, signal: stack.signal })
  assert.equal(largeDetail.status, 200)
  assert.equal(await largeDetail.text(), big.original)
  const imageBody = await readerCall(uploadOrigin, `/artifacts/${documentId}/pages/${largeImageId}/content?revision=1`)
  assert.equal(imageBody.status, 200)
  assert.deepEqual(new Uint8Array(await imageBody.arrayBuffer()), largeImage)
  assert.equal(await stack.sql(`SELECT count(*) FROM pg_stat_activity
    WHERE application_name='spool_blood_export' AND state<>'idle'`), "0")
  firstSlow.destroy()
  await waitFor("disconnected HTTP export slot", async () => {
    const response = await candidate.fetch(route, { method: "HEAD", signal: stack.signal })
    return response.status === 200 ? true : undefined
  }, 5000, stack.signal)
  secondSlow.destroy()
  console.log("PASS two stalled exports leave health, manifests, browser pages and large buffered reads responsive")

  await expectRejected(exportFromBlood(source.source_id, session, rawRevision), /revision changed/)
  const mismatched = new URL(database)
  mismatched.hostname = "127.0.0.1"
  await expectRejected(exportFromBlood(source.source_id, session, revision, { ...pgEnv, DATABASE_URL: mismatched.href }), /database unavailable/)
  const incorrectPassword = new URL(database)
  incorrectPassword.password = "wrong"
  await expectRejected(exportFromBlood(source.source_id, session, revision, { ...pgEnv, DATABASE_URL: incorrectPassword.href }), /database unavailable/)
  console.log("PASS libpq requires the expected TLS identity and SCRAM password, and rejects a stale revision")

  // Block the reader inside a batch. The fixture writer bypasses the read policy.
  await stack.sql(`CREATE FUNCTION hold_export_batch(id text) RETURNS boolean LANGUAGE plpgsql AS $$
    BEGIN
      IF id = 'large' AND current_query() LIKE '%WITH candidates AS MATERIALIZED%' THEN
        PERFORM pg_advisory_xact_lock(4601);
      END IF;
      RETURN true;
    END $$;
    ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
    CREATE POLICY hold_export ON messages FOR SELECT TO export_reader USING (hold_export_batch(message_id));`)
  const holder = new SQL(`postgres://spool:local-spool-only@${address}/spool`)
  let interrupted: Promise<void> | undefined
  let interruptedHttp: Promise<string> | undefined
  const interruptedFile = path.join(root, "interrupted.ndjson")
  let nextRevision: string
  try {
    nextRevision = await holder.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(4601)`
      const child = exportFromBlood(source.source_id, session, revision)
      interrupted = Promise.all([
        child.exited, new Response(child.stderr).text(),
        assert.rejects(verify(child.stdout, reference, revision), /Incomplete transcript/),
      ]).then(([exit, error]) => {
        assert.equal(exit, 1)
        assert.match(error, /revision changed/)
      })
      void interrupted.catch(() => {})
      interruptedHttp = saveTranscript(localArchive, { session: reference, revision, path: interruptedFile }, stack.signal, true)
      void interruptedHttp.catch(() => {})
      await waitFor("export blocked inside a batch", async () => {
        const rows = await stack.sql("SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=4601 AND NOT granted")
        return rows === "2" ? true : undefined
      }, 5000, stack.signal)
      return capture(['{"id":"new","type":"user"}'], [...allIds, "new"], revision)
    })
    await interrupted
    assert.equal(JSON.parse((await interruptedHttp)!).error.code, "export_failed")
    assert.equal(await Bun.file(interruptedFile).exists(), false)
  } finally {
    await holder.close()
  }
  await stack.sql("ALTER TABLE messages DISABLE ROW LEVEL SECURITY")
  console.log("PASS a capture during export prevents a valid footer")

  const flipRenderingDigest = "UPDATE messages SET rendering_digest=set_byte(rendering_digest,0,255-get_byte(rendering_digest,0)) WHERE message_id='large'"
  await stack.sql(flipRenderingDigest)
  await expectRejected(exportFromBlood(source.source_id, session, nextRevision), /invalid archive/)
  await stack.sql(flipRenderingDigest)
  console.log("PASS a rendering that disagrees with its capture digest prevents a valid footer")

  await stack.sql("UPDATE messages SET detail=set_byte(detail,octet_length(detail)-1,255-get_byte(detail,octet_length(detail)-1)) WHERE message_id='packed'")
  await expectRejected(exportFromBlood(source.source_id, session, nextRevision), /invalid archive/)
  console.log("PASS a damaged historical Zstd frame prevents a valid footer")

  const operator = async (...args: string[]) => {
    const result = await output(runBlood(args))
    assert.equal(result.code, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const issued = await operator("source", "add", "--label", "Blood operator fixture")
  const rotated = await operator("source", "rotate", issued.source_id)
  assert.equal(rotated.source_id, issued.source_id)
  assert.notEqual(rotated.token, issued.token)
  const accessProbe = (token: string) => testArchive(origin, token).fetch("/v1/artifacts?limit=1", { signal: stack.signal })
  assert.equal((await accessProbe(issued.token)).status, 401)
  assert.equal((await accessProbe(rotated.token)).status, 200)
  await operator("source", "revoke", issued.source_id)
  assert.equal((await accessProbe(rotated.token)).status, 401)
  const purged = await operator("session", "purge", source.source_id, rewindId)
  assert.equal(purged.deleted, true)
  assert.equal((await sendRewind(purged.revision, ["a"], [replacement])).status, 410)
  await operator("session", "purge", source.source_id, "blood-near-limit")
  assert.equal((await operator("session", "rebuild-timeline", source.source_id, writerId)).queued, 2)

  const unpack = await output(runBlood(["session", "unpack", "--limit", "1"]))
  assert.ok(unpack.code === 0 || unpack.code === 1, unpack.stderr)
  assert.equal(JSON.parse(unpack.stdout).converted, 1)
  console.log("PASS Blood operator commands rotate and revoke credentials, purge evidence, rebuild projection, and unpack verified evidence")

  const expiredId = await createArtifact("Expire this fixture")
  const expiredPage = await uploadPage(expiredId, "Guide", "text/plain", "Guide to the fixture")
  await command(["docker", "stop", serverName])
  assert.equal(await server.exited, 0)
  await stack.compose("stop", "server")
  await stack.sql(`UPDATE artifacts SET published_at=now()-interval '3 days' WHERE id IN ('${expiredId}', '${documentId}')`)
  const sweep = await operator("artifact", "sweep", "--dry-run")
  assert.deepEqual(sweep.eligible.map(({ artifact_id }: { artifact_id: string }) => artifact_id), [expiredId])
  const projectorLog = Bun.file(path.join(root, "blood-projector.log"))
  projectorServer = Bun.spawn(bloodCommand(["serve", "0"], pgEnv), {
    stdin: "ignore", stdout: "ignore", stderr: projectorLog,
  })
  await waitFor("published original-only evidence", async () => {
    assert.equal(projectorServer?.exitCode, null, await projectorLog.text())
    const speech = await stack.sql(`SELECT discovery_text FROM timeline_entries WHERE session_id='${writerId}' AND message_id='a'`)
    return speech === "verbatim 雪" ? true : undefined
  }, 10000, stack.signal)
  assert.equal(await stack.sql(`SELECT invalid_evidence FROM timeline_entries WHERE message_id='packed'`), "f") // already published
  assert.equal(await stack.sql(`SELECT archive_title FROM sessions WHERE session_id='${laterSession}'`), "Reader snow")
  await waitFor("artifact retention", async () => {
    const found = await stack.sql(`SELECT count(*) FROM artifacts WHERE id='${expiredId}' AND expired_at IS NOT NULL`)
    return found === "1" ? true : undefined
  }, 10000, stack.signal)
  const projectorAddress = (await projectorLog.text()).match(/spool-archive listening on (127\.0\.0\.1:\d+)/)?.[1]
  assert(projectorAddress)
  const projected = testArchive(`http://${projectorAddress}`, source.token)
  const expired = await projected.fetch(`/v1/artifacts/${expiredId}`, { signal: stack.signal })
  assert.equal(expired.status, 200, await expired.clone().text())
  const tombstone = await expired.json()
  assert(tombstone.expired_at)
  assert.deepEqual(tombstone.pages, [])
  assert.equal((await projected.fetch(`/v1/pages/${expiredPage}`, { signal: stack.signal })).status, 404)
  assert.equal(await stack.sql(`SELECT count(*) FROM artifact_pages WHERE artifact_id='${documentId}' AND share_token IS NOT NULL`), "1")
  assert.equal(await stack.sql(`SELECT count(*) FROM artifact_attachments WHERE id='${imageAttachment}'`), "1")
  assert.deepEqual(await operator("artifact", "purge", expiredId), { id: expiredId, deleted: true })
  console.log("PASS the Bun projector publishes historical evidence; retention protects actively shared artifacts and leaves expired tombstones")

  // Rehearse restoring the archive and switching writer epochs.
  {
    await stack.sql("CREATE DATABASE blood_handoff")
    await stack.compose("exec", "--no-TTY", "db", "sh", "-ec",
      "set -o pipefail; pg_dump -U spool --no-owner --no-acl spool | psql -U spool -d blood_handoff -X -q -v ON_ERROR_STOP=1")
    const handoffDb = new URL(migrationDb)
    handoffDb.pathname = "/blood_handoff"
    tlsAccess = await startAccess({ cert: Bun.file(certificate), key: Bun.file(key) })
    const launch = async (name: string, port: number, env: Record<string, string>) => {
      handoffContainers.add(name)
      await command(["docker", "run", "--detach", "--name", name, "--network", "host", "--memory", "512m",
        "--mount", `type=bind,src=${root},dst=${root},readonly`,
        "--mount", `type=bind,src=${certificate},dst=/etc/ssl/certs/ca-certificates.crt,readonly`,
        ...Object.entries({
          PORT: `127.0.0.1:${port}`, SPOOL_INTERNAL_PORT: `${freePort()}`, DATABASE_URL: handoffDb.href, SPOOL_TIMELINE_WORKER: "", ...env,
        }).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
        image])
      const url = `http://127.0.0.1:${port}`
      await waitFor(name, async () => {
        if ((await command(["docker", "inspect", "--format", "{{.State.Running}}", name])) === "false") {
          throw Error(`${name} stopped before becoming healthy`)
        }
        const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(500) }).catch(() => undefined)
        return response?.ok ? true : undefined
      }, 10000, stack.signal).catch(async error => {
        const logs = await output(Bun.spawn(["docker", "logs", name], { stdout: "pipe", stderr: "pipe" }))
        throw Error(`${name}: ${logs.stdout}\n${logs.stderr}`, { cause: error })
      })
      return url
    }
    const previousName = `${stack.project}-previous`
    const previousUrl = await launch(previousName, freePort(), { SPOOL_REVISION_EPOCH: "0" })
    const previous = testArchive(previousUrl, source.token)
    // Migration 13 used an empty parent ID as a repair marker.
    await stack.compose("exec", "--no-TTY", "db", "psql", "-U", "spool", "-d", "blood_handoff", "-v", "ON_ERROR_STOP=1", "-c",
      `UPDATE sessions s SET parent_id='',info=fixture.info::json,info_sha256=sha256(convert_to(fixture.info,'UTF8'))
       FROM (SELECT source_id,session_id,left(info::text,-1)||',"parentID":"${session}"}' AS info
         FROM sessions WHERE session_id='${laterSession}') fixture
       WHERE (s.source_id,s.session_id)=(fixture.source_id,fixture.session_id)`)
    const candidateName = `${stack.project}-handoff`
    const imageEnv = { ...tlsAccess.env, SPOOL_REVISION_EPOCH: "3" }
    const badName = `${candidateName}-bad-config`
    await assert.rejects(launch(badName, freePort(), { ...imageEnv, ACCESS_AUD: "" }), /could not serve HTTP/)
    const preflightEpoch = await stack.compose("exec", "--no-TTY", "db", "psql", "-U", "spool", "-d", "blood_handoff", "-XAt", "-c",
      "SELECT epoch FROM archive_revision_state")
    assert.equal(preflightEpoch, "0")
    const imageUrl = await launch(candidateName, freePort(), imageEnv)
    const current = testArchive(imageUrl, source.token)
    const fixture = `${source.source_id}/${writerId}`
    const manifest = await current.fetch(`/v1/sync/sessions/${writerId}/manifest`, { signal: stack.signal })
    assert.equal(manifest.status, 200, await manifest.clone().text())
    const before = (await manifest.json()).revision as string
    const pinned = `/v1/transcript-export?${new URLSearchParams({ session: fixture, revision: before })}`
    const [oldExport, newExport] = await Promise.all([previous.fetch(pinned, {}), current.fetch(pinned, {})])
    assert.equal(oldExport.status, 200)
    assert.equal(newExport.status, 200)
    const [oldRecords, newRecords] = await Promise.all([oldExport.text(), newExport.text()])
    assert.deepEqual(decodeExport(newRecords), decodeExport(oldRecords))
    const update = {
      base_revision: before, format: "opencode.v2", upstream_version: "synthetic", collector_version: "synthetic",
      captured_at: "2024-01-01T10:00:00Z", info: { id: writerId, title: "After handoff" }, message_order: ["a", "b"], upsert_messages: [],
    }
    const staleWrite = await previous.fetch(capturePath, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(update), signal: stack.signal,
    })
    assert.equal(staleWrite.status, 503, await staleWrite.clone().text())
    const advanced = await jsonCall(current, capturePath, update)
    assert(BigInt(advanced.revision) > BigInt(before))
    assert.equal((await current.fetch(pinned, { signal: stack.signal })).status, 409)
    const validReader = await fetch(`${imageUrl}/api/sessions`, {
      headers: { "cf-access-jwt-assertion": tlsAccess.assertion }, signal: stack.signal,
    })
    assert.equal(validReader.status, 200, await validReader.clone().text())
    const child = await fetch(`${imageUrl}/api/sessions/${source.source_id}/${laterSession}?limit=1`, {
      headers: { "cf-access-jwt-assertion": tlsAccess.assertion }, signal: stack.signal,
    })
    assert.equal(child.status, 200, await child.clone().text())
    assert.equal((await child.json()).parent_session, compact)
    const wrongIssuer = await fetch(`${imageUrl}/api/sessions`, { headers: readerHeaders, signal: stack.signal })
    assert.equal(wrongIssuer.status, 403)
    const homepage = await fetch(`${imageUrl}/`, { headers: { "cf-access-jwt-assertion": tlsAccess.assertion }, signal: stack.signal })
    assert.equal(homepage.status, 200)
    assert.match(await homepage.text(), /<script type="module"[^>]*\/assets\//)
    const drainLock = new SQL(`postgres://spool:local-spool-only@${address}/blood_handoff`)
    let stopping: Promise<string> | undefined
    let duringDrain: Promise<Response> | undefined
    try {
      await drainLock.begin(async tx => {
        await tx`SELECT revision FROM sessions WHERE source_id=${source.source_id} AND session_id=${writerId} FOR UPDATE`
        duringDrain = current.fetch(capturePath, {
          method: "POST", headers: { "content-type": "application/json" }, signal: stack.signal,
          body: JSON.stringify({ ...update, base_revision: advanced.revision, info: { id: writerId, title: "Drained write" } }),
        })
        void duringDrain.catch(() => {})
        await waitFor("packaged write in flight", async () => {
          const [{ waiting }] = await drainLock`SELECT EXISTS (SELECT FROM pg_stat_activity
            WHERE application_name='spool_blood_export' AND datname=current_database()
              AND wait_event_type='Lock' AND query LIKE '%FROM sessions WHERE source_id=$1::uuid AND session_id=$2 FOR UPDATE%') AS waiting`
          return waiting || undefined
        }, 2500, stack.signal)
        stopping = command(["docker", "stop", "--time", "40", candidateName])
        void stopping.catch(() => {})
        await waitFor("ingress stops accepting new requests", async () => {
          const health = await fetch(`${imageUrl}/healthz`, {
            headers: { connection: "close" }, signal: AbortSignal.timeout(400),
          }).catch(() => undefined)
          return health === undefined || undefined
        }, 2500, stack.signal)
      })
    } finally {
      await drainLock.close()
    }
    assert(duringDrain && stopping)
    const drained = await duringDrain
    assert.equal(drained.status, 200, await drained.clone().text())
    const drainedRevision = (await drained.json()).revision
    await stopping
    assert.equal(await command(["docker", "inspect", "--format", "{{.State.ExitCode}}", candidateName]), "0")
    await command(["docker", "rm", candidateName])
    handoffContainers.delete(candidateName)
    const rolledUrl = await launch(candidateName, freePort(), imageEnv)
    const after = await testArchive(rolledUrl, source.token).fetch(`/v1/sync/sessions/${writerId}/manifest`, { signal: stack.signal })
    assert.equal((await after.json()).revision, drainedRevision)
    console.log("PASS the packaged image verifies Access, preserves restored evidence, fences a stale writer and drains a snapshot before restart")
  }
  complete = true
} catch (error) {
  const logs = await stack.compose("logs", "--no-color", "--tail", "60").catch(() => "")
  if (logs) await Bun.write(path.join(root, "compose.log"), logs)
  console.error(`Blood validation logs retained in ${root}`)
  throw error
} finally {
  for (const client of slowClients) client.destroy()
  access?.stop()
  tlsAccess?.stop()
  for (const name of handoffContainers) await command(["docker", "rm", "--force", name]).catch(() => {})
  if (daemon?.exitCode === null) {
    daemon.kill()
    await daemon.exited
  }
  if (daemonRoot) await rm(daemonRoot, { recursive: true, force: true })
  if (server?.exitCode === null) {
    await command(["docker", "stop", serverName]).catch(() => server?.kill())
    await server.exited
  }
  if (projectorServer?.exitCode === null) {
    projectorServer.kill()
    await projectorServer.exited
  }
  exporters.abort()
  releaseSignals()
  await stack.down(true)
  if (complete) await rm(root, { recursive: true, force: true })
}
