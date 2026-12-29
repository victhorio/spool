import assert from "node:assert/strict"
import { closeSync, openSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { buildArchiveServer } from "../archive-server"
import { command, waitFor } from "../command"
import { startNativePostgres } from "../native-postgres"

export class RetrievalRuntime {
  readonly container: string
  readonly lifetime = new AbortController()
  readonly signal = this.lifetime.signal
  readonly env: Record<string, string | undefined>
  private readonly stops: (() => Promise<void>)[] = []
  url = ""
  stopServer: () => Promise<void> = async () => {}
  private database = ""
  private readonly binary: string
  private native: Awaited<ReturnType<typeof startNativePostgres>> | undefined

  constructor(readonly root: string, readonly repository: string, private readonly postgresBin = process.env.SPOOL_TEST_POSTGRES_BIN) {
    this.container = `spool-${path.basename(root)}`.toLowerCase()
    this.binary = path.join(root, "spool-archive")
    this.env = {
      PATH: process.env.PATH, HOME: path.join(root, "home"),
      XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"),
      XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache"),
      TMPDIR: path.join(root, "tmp"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Synthetic Spool", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Synthetic Spool", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    }
  }

  handleSignals() {
    const interrupt = (signal: "SIGINT" | "SIGTERM") => {
      process.exitCode = signal === "SIGINT" ? 130 : 143
      this.lifetime.abort(new Error(`Interrupted by ${signal}`))
    }
    const sigint = () => interrupt("SIGINT")
    const sigterm = () => interrupt("SIGTERM")
    process.on("SIGINT", sigint)
    process.on("SIGTERM", sigterm)
    return () => { process.off("SIGINT", sigint); process.off("SIGTERM", sigterm) }
  }

  async up(beforeServe?: () => Promise<void>, serveEnv: Record<string, string> = {}) {
    await Promise.all(["home", "config", "data", "state", "cache", "tmp"].map((name) => mkdir(path.join(this.root, name), { recursive: true })))
    const results = await Promise.allSettled([
      buildArchiveServer(this.repository, this.binary),
      command([process.execPath, "build", "--compile", "scripts/timeline-worker.ts", "--outfile", path.join(this.root, "spool-timeline")], this.repository),
      command([process.execPath, "build", "--compile", "scripts/artifact-worker.ts", "--outfile", path.join(this.root, "spool-artifact-worker")], this.repository),
      this.postgresBin ? this.startNative(this.postgresBin) : command(["docker", "run", "--detach", "--name", this.container,
        "--publish", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql/data:rw,nosuid",
        "--memory", "512m", "-e", "POSTGRES_USER=spool", "-e", "POSTGRES_DB=spool",
        "-e", "POSTGRES_PASSWORD=retrieval-validation-only", "postgres:17-alpine"], this.repository),
    ])
    for (const result of results) if (result.status === "rejected") throw result.reason
    if (!this.native) {
      await waitFor("disposable PostgreSQL", async () => {
        this.signal.throwIfAborted()
        return command(["docker", "exec", this.container, "pg_isready", "-h", "127.0.0.1", "-U", "spool", "-d", "spool"], this.repository).then(() => true, () => undefined)
      }, 30_000, this.signal)
      const address = await command(["docker", "port", this.container, "5432/tcp"], this.repository)
      assert.match(address, /^127\.0\.0\.1:\d+$/)
      this.database = `postgres://spool:retrieval-validation-only@${address}/spool`
    }
    await this.admin("migrate")
    await beforeServe?.()
    this.url = await this.start(serveEnv)
    await waitFor("Blood ingestion readiness", async () => {
      const response = await fetch(`${this.url}/healthz`, { signal: AbortSignal.any([this.signal, AbortSignal.timeout(2_000)]) }).catch(() => undefined)
      return response?.ok ? true : undefined
    }, 30_000, this.signal)
  }

  private async startNative(bin: string) {
    this.native = await startNativePostgres(this.root, bin, this.env)
    this.database = this.native.url
  }

  private async start(serveEnv: Record<string, string>) {
    const filename = path.join(this.root, "serve.log")
    const log = openSync(filename, "a", 0o600)
    const child = Bun.spawn([this.binary, "serve", "0"], {
      cwd: this.root, env: {
        ...this.archiveEnv(), ...serveEnv, SPOOL_COMPRESS_DETAILS: "1",
        SPOOL_TIMELINE_WORKER: path.join(this.root, "spool-timeline"),
      },
      stdin: "ignore", stdout: log, stderr: log,
    })
    closeSync(log)
    let stopping: Promise<void> | undefined
    const stop = () => stopping ??= (async () => {
      if (child.exitCode !== null) return
      child.kill("SIGTERM")
      const timeout = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL") }, 10_000)
      try { await child.exited } finally { clearTimeout(timeout) }
    })()
    this.stops.push(stop)
    this.stopServer = stop
    return waitFor("Blood listener", async () => {
      const output = await Bun.file(filename).text()
      assert.equal(child.exitCode, null, `Server exited: ${output}`)
      const address = output.match(/spool-archive listening on (127\.0\.0\.1:\d+)/)?.[1]
      return address ? `http://${address}` : undefined
    }, 30_000, this.signal)
  }

  admin(...args: string[]) {
    this.signal.throwIfAborted()
    return command([this.binary, ...args], this.root, this.archiveEnv())
  }

  private archiveEnv() {
    return { ...this.env, DATABASE_URL: this.database, SPOOL_MIGRATIONS_DIR: path.join(this.repository, "server-blood/migrations"),
      SPOOL_ARTIFACT_WORKER: path.join(this.root, "spool-artifact-worker") }
  }

  sql(query: string) {
    this.signal.throwIfAborted()
    if (this.native) return this.native.sql(query)
    return command(["docker", "exec", this.container, "psql", "-U", "spool", "-d", "spool", "-X", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-c", query], this.repository)
  }

  async down() {
    const results = await Promise.allSettled(this.stops.map((stop) => stop()))
    if (this.postgresBin) {
      await this.native?.stop()
    } else {
      await command(["docker", "rm", "--force", "--volumes", this.container], this.repository).catch(async (error) => {
        const remaining = await command(["docker", "ps", "--all", "--filter", `name=^/${this.container}$`, "--format", "{{.Names}}"], this.repository)
        if (remaining) throw error
      })
      assert.equal(await command(["docker", "ps", "--all", "--filter", `name=^/${this.container}$`, "--format", "{{.Names}}"], this.repository), "", "Disposable PostgreSQL leaked")
    }
    for (const result of results) if (result.status === "rejected") throw result.reason
  }
}
