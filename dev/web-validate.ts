import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { startAccess } from "./access"
import { buildArchiveServer } from "./archive-server"
import { command, waitFor } from "./command"
import { startOriginRelay } from "./origin-relay"
import { LocalStack, type Source } from "./stack"
import { envelope, fixtures } from "../web/tests/fixtures"

const repository = path.resolve(import.meta.dir, "..")
const local = path.join(repository, ".local")
await mkdir(local, { recursive: true })
const root = await mkdtemp(path.join(local, "web-validate-"))
const stack = new LocalStack(root)
const releaseSignals = stack.handleSignals()
const shareRelay = startOriginRelay("[::1]")
const previewRelay = startOriginRelay("localhost")
const readerRelay = startOriginRelay("127.0.0.1")
let browser: Bun.Subprocess | undefined
let access: Awaited<ReturnType<typeof startAccess>> | undefined
let tests: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined
let passed = false
const stopTests = () => tests?.kill("SIGTERM")
stack.signal.addEventListener("abort", stopTests, { once: true })

try {
  // The Compose server ingests the fixtures; the separate reader only reads them.
  const composeOverride = path.join(root, "compose.override.yaml")
  await Bun.write(composeOverride, `services:
  server:
    environment:
      SPOOL_COMPRESS_DETAILS: "1"
`)
  console.log(`Building and starting isolated containers (${stack.project})`)
  const binary = path.join(root, "spool-archive")
  const startup = await Promise.allSettled([
    stack.compose("--file", composeOverride, "up", "--build", "--detach", "--wait", "db", "server")
      .then(() => stack.ready()),
    command(["bun", "run", "web:build"], repository),
    buildArchiveServer(repository, binary),
  ])
  for (const result of startup) if (result.status === "rejected") throw result.reason
  stack.signal.throwIfAborted()
  const sources: Record<string, Source> = {
    studio: await stack.source("studio"),
    laptop: await stack.source("laptop"),
    agy: await stack.source("antigravity"),
  }
  for (const fixture of fixtures) {
    const response = await fetch(`${stack.url}/v1/sync/sessions/${fixture.id}/snapshot`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${sources[fixture.source]!.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(envelope(fixture)),
      signal: stack.signal,
    })
    assert.equal(response.status, 201, `Failed to seed ${fixture.title}`)
  }
  const packed = await stack.sql(`SELECT message_id FROM messages
    WHERE source_id = '${sources.studio!.source_id}' AND session_id = 'ses_reader'
      AND message_id IN ('message-preflight-0', 'message-preflight-1')
      AND detail IS NOT NULL AND payload IS NULL AND retrieval_text IS NULL
    ORDER BY message_id`)
  assert.equal(packed, "message-preflight-0\nmessage-preflight-1", "browser tool fixtures must be packed")
  // Older projections still have conversation text but no outline.
  await stack.sql(`UPDATE messages SET outline = NULL
    WHERE source_id = '${sources.laptop!.source_id}' AND session_id = 'ses_reader'`)
  await waitFor("archive timeline projections", async () =>
    await stack.sql("SELECT count(*) FROM timeline_entries WHERE items IS NULL") === "0" || undefined,
    30_000, stack.signal)
  // The first maintenance pass should expire this never-opened artifact.
  await stack.sql(`INSERT INTO artifacts
    (id, source_id, session_id, title, media_type, revision, size, text_content, created_at, updated_at)
    VALUES ('art_aaaaaaaaaaaa', '${sources.laptop!.source_id}', 'ses_paged', 'Expired planning notes',
            'text/plain', 1, 15, 'Removed payload', now() - interval '3 days', now() - interval '3 days')`)
  const address = await stack.compose("port", "db", "5432")
  const log = path.join(root, "serve.log")
  access = await startAccess()
  const readerOrigin = "https://reader.spool.example.test"
  browser = Bun.spawn([binary, "serve", "0"], {
    cwd: repository,
    env: {
      ...process.env,
      ...access.env,
      DATABASE_URL: `postgres://spool:local-spool-only@${address}/spool`,
      ASSETS_DIR: path.join(repository, "web/dist"),
      PUBLIC_SHARE_ORIGIN: shareRelay.origin,
      PUBLIC_SHARE_READER_ORIGIN: readerOrigin,
      ARTIFACT_PREVIEW_ORIGIN: previewRelay.origin,
      ARTIFACT_READER_ORIGIN: readerRelay.origin,
    },
    stdout: "ignore",
    stderr: Bun.file(log),
  })
  const url = await waitFor(
    "web reader",
    async () => {
      if (browser?.exitCode !== null)
        throw new Error(`Server exited: ${await Bun.file(log).text()}`)
      const output = await Bun.file(log).text()
      const address = output.match(/spool-archive listening on (127\.0\.0\.1:\d+)/)?.[1]
      return address ? `http://${address}` : undefined
    },
    30_000,
    stack.signal,
  )
  shareRelay.forwardTo(url)
  previewRelay.forwardTo(url)
  readerRelay.forwardTo(url)
  const unauthenticated = await fetch(`${url}/api/sessions`, { signal: stack.signal })
  assert.equal(unauthenticated.status, 403, "the reader must require an Access assertion")
  console.log(`Testing the built frontend against Blood HTTP, synthetic Access and isolated PostgreSQL: ${readerRelay.origin}`)
  stack.signal.throwIfAborted()
  tests = Bun.spawn([process.execPath, "run", "test"], {
    cwd: path.join(repository, "web"),
    env: {
      ...process.env,
      SPOOL_WEB_URL: readerRelay.origin,
      SPOOL_WEB_PREVIEW_ORIGIN: previewRelay.origin,
      SPOOL_WEB_SHARE_ORIGIN: shareRelay.origin,
      SPOOL_WEB_FIXTURES: JSON.stringify(sources),
      SPOOL_WEB_ACCESS: access.assertion,
      SPOOL_WEB_READER_ORIGIN: readerOrigin,
      SPOOL_INGEST_URL: stack.url,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(tests.stdout).text(),
    new Response(tests.stderr).text(),
    tests.exited,
  ])
  console.log(stdout)
  if (code !== 0) throw new Error(`Browser tests exited ${code}: ${stderr}`)
  stack.signal.throwIfAborted()
  passed = true
} catch (error) {
  if (!stack.signal.aborted) throw error
} finally {
  stack.signal.removeEventListener("abort", stopTests)
  if (tests?.exitCode === null) {
    tests.kill("SIGTERM")
    await tests.exited
  }
  if (browser) {
    browser.kill("SIGTERM")
    await browser.exited
  }
  await access?.stop()
  await shareRelay.stop()
  await previewRelay.stop()
  await readerRelay.stop()
  try {
    await stack.down(true)
  } finally {
    releaseSignals()
  }
  if (passed) await rm(root, { recursive: true, force: true })
  else console.error(`Validation logs retained in ${root}`)
}
