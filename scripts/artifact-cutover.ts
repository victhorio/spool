import { constants, type Stats } from "node:fs"
import { lstat, mkdir, open, realpath, unlink, rmdir } from "node:fs/promises"
import { dirname, isAbsolute, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { loadLegacyHtml } from "./artifact-cutover/legacy-html"
import { plan, sha256 } from "./artifact-cutover/plan"
import { readSnapshot, stage, stageScript, validConnection } from "./artifact-cutover/postgres"

const usage = `Usage: bun --no-env-file scripts/artifact-cutover.ts <dry-run|prepare|import|emit-stage>
  --socket ABSOLUTE_DIR --port PORT --database NAME [--user ROLE]
  prepare: --output NEW_PRIVATE_DIRECTORY
  import:  --input PRIVATE_DIRECTORY (requires SPOOL_ARTIFACT_CUTOVER_SHA256)
  emit-stage: --input PRIVATE_DIRECTORY --output NEW_PRIVATE_DIRECTORY (no database connection)
Set SPOOL_CUTOVER_READER_ORIGIN and SPOOL_CUTOVER_SHARE_READER_ORIGIN explicitly; use empty for no origin.
SPOOL_CUTOVER_REVIEWED_HTML_SHA256: optional private approval for one reviewed original HTML document.`
const privateFiles = ["manifest.json", "originals.json", "manifest.sha256"] as const
const origins = { reader: "SPOOL_CUTOVER_READER_ORIGIN", shareReader: "SPOOL_CUTOVER_SHARE_READER_ORIGIN" }
const repository = fileURLToPath(new URL("..", import.meta.url))
let failure = "invalid_arguments"

function assert(condition: unknown): asserts condition {
  if (!condition) throw new Error(failure)
}

function origin(name: string) {
  const value = Bun.env[name]
  assert(value !== undefined)
  if (!value) return ""
  const url = new URL(value)
  assert((url.protocol === "https:" || url.protocol === "http:") &&
    url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password)
  return url.origin
}

function ownedPrivate(info: Stats) {
  return info.uid === process.getuid?.() && (info.mode & 0o077) === 0
}

function hasNoForeignAcl(path: string) {
  if (process.platform !== "darwin") return true
  const listing = Bun.spawnSync(["/bin/ls", "-lde", path], { stderr: "ignore", env: { LC_ALL: "C" } })
  return listing.success && listing.stdout.toString().trimEnd().split("\n").length === 1
}

function outsideRepo(path: string) {
  const offset = relative(repository, path)
  return offset === ".." || offset.startsWith("../")
}

async function resolvePrivatePath(path: string) {
  assert(isAbsolute(path) && !/[\p{Cc}]/u.test(path))
  const parent = await realpath(dirname(path))
  assert(ownedPrivate(await lstat(parent)) && hasNoForeignAcl(parent))
  const resolved = join(parent, relative(dirname(path), path))
  assert(outsideRepo(resolved))
  return resolved
}

async function writePrivate(path: string, files: ReadonlyArray<readonly [string, string]>) {
  const directory = await resolvePrivatePath(path)
  await mkdir(directory, { mode: 0o700 })
  const written: string[] = []
  try {
    assert(hasNoForeignAcl(directory))
    for (const [name, content] of files) {
      const file = join(directory, name)
      const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      written.push(file)
      try {
        assert(ownedPrivate(await handle.stat()) && hasNoForeignAcl(file))
        await handle.writeFile(content, "utf8")
        await handle.sync()
      } finally { await handle.close() }
    }
  } catch (error) {
    for (const file of written) await unlink(file).catch(() => undefined)
    await rmdir(directory).catch(() => undefined)
    throw error
  }
}

async function readPlan(path: string) {
  const directory = await resolvePrivatePath(path)
  const info = await lstat(directory)
  assert(info.isDirectory() && ownedPrivate(info) && hasNoForeignAcl(directory))
  return await Promise.all(privateFiles.map(async name => {
    const file = join(directory, name)
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      assert(info.isFile() && ownedPrivate(info) && hasNoForeignAcl(file))
      return await handle.readFile()
    } finally { await handle.close() }
  }))
}

function approval() {
  failure = "approval_required"
  const approved = Bun.env.SPOOL_ARTIFACT_CUTOVER_SHA256
  assert(approved && /^[0-9a-f]{64}$/.test(approved))
  return approved
}

async function emitApprovedStage(input: string, output: string) {
  const digest = approval()
  failure = "private_manifest_rejected"
  const [savedBody, savedOriginals, savedDigest] = await readPlan(input) as [Buffer, Buffer, Buffer]
  const body = savedBody.toString("utf8")
  assert(Buffer.from(body).equals(savedBody) && sha256(body) === digest && savedDigest.equals(Buffer.from(digest + "\n")))
  const manifest = JSON.parse(body) as ReturnType<typeof plan>["manifest"]
  assert(manifest.version === 1)
  const originals = JSON.parse(savedOriginals.toString("utf8")) as ReturnType<typeof plan>["originals"]
  const changed = manifest.documents.filter(doc => doc.new_text !== null)
  assert(changed.length === originals.length && originals.every((original, index) => {
    const doc = changed[index]
    return doc?.document_id === original.document_id && doc.old_revision === original.old_revision &&
      doc.old_sha256 === original.old_sha256 && sha256(original.text) === original.old_sha256
  }) && Buffer.from(JSON.stringify(originals)).equals(savedOriginals))
  failure = "private_output_failed"
  await writePrivate(output, [["stage.sql", await stageScript(body, digest, false)]])
  console.log(JSON.stringify({ status: "ok", operation: "emit-stage" }))
}

async function main() {
  if (Bun.argv.slice(2).join(" ") === "--help") {
    console.log(usage)
    return
  }
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true,
    options: {
      socket: { type: "string" }, port: { type: "string" }, database: { type: "string" },
      user: { type: "string" }, output: { type: "string" }, input: { type: "string" },
    },
  })
  const operation = positionals[0]
  assert(positionals.length === 1 && ["dry-run", "prepare", "import", "emit-stage"].includes(operation ?? ""))
  const { socket, port, database, user, output, input } = values
  if (operation === "emit-stage") {
    assert(input && output && !socket && !port && !database && !user)
    await emitApprovedStage(input, output)
    return
  }
  assert(socket && port && database)
  assert(operation === "dry-run" ? !output && !input : operation === "prepare" ? output && !input : input && !output)
  const connection = { socket, port, database, user }
  assert(validConnection(connection))
  failure = "invalid_legacy_origin"
  const configured = { reader: origin(origins.reader), shareReader: origin(origins.shareReader) }
  failure = "invalid_reviewed_script_digest"
  const reviewedHtmlSha256 = Bun.env.SPOOL_CUTOVER_REVIEWED_HTML_SHA256
  assert(reviewedHtmlSha256 === undefined || /^[0-9a-f]{64}$/.test(reviewedHtmlSha256))
  const approved = operation === "import" ? approval() : undefined
  failure = "legacy_renderer_unavailable"
  const legacyHtml = await loadLegacyHtml(repository)
  failure = "snapshot_read_failed"
  const snapshot = await readSnapshot(connection)
  failure = "conversion_failed"
  const result = plan(snapshot, configured, legacyHtml, reviewedHtmlSha256)
  const blocked = Object.keys(result.errors).length !== 0
  if (!blocked && operation !== "dry-run") {
    const body = JSON.stringify(result.manifest)
    const originals = JSON.stringify(result.originals)
    const digest = sha256(body)
    const files = [body, originals, digest + "\n"]
    if (output) {
      failure = "private_output_failed"
      await writePrivate(output, privateFiles.map((name, index) => [name, files[index]!] as const))
    } else {
      failure = "private_manifest_rejected"
      const saved = await readPlan(input!)
      assert(files.every((expected, index) => Buffer.from(expected).equals(saved[index]!)) && digest === approved)
      failure = "staging_failed"
      await stage(connection, body, digest)
    }
  }
  console.log(JSON.stringify({ status: blocked ? "blocked" : "ok", operation, counts: result.counts, errors: result.errors }))
  if (blocked) process.exitCode = 1
}

try {
  process.umask(0o077)
  await main()
} catch {
  console.log(JSON.stringify({ status: "blocked", errors: { [failure]: 1 } }))
  process.exitCode = 1
}
