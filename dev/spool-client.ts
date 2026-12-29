import { rmSync } from "node:fs"
import { chmod, mkdir, mkdtemp } from "node:fs/promises"
import path from "node:path"
import { homedir } from "node:os"
import { command, waitFor } from "./command"
import { openArchive } from "../plugin/src/archive"
import type { startOpenCode } from "./opencode"

const repository = path.resolve(import.meta.dir, "..")
let build: Promise<string> | undefined

export function buildDaemon(): Promise<string> {
  return build ??= (async () => {
    const local = path.join(repository, ".local")
    await mkdir(local, { recursive: true })
    const directory = await mkdtemp(path.join(local, "b-"))
    process.once("exit", () => rmSync(directory, { recursive: true, force: true }))
    const binary = path.join(directory, "spool")
    const blood = Bun.which("blood") ?? path.join(homedir(), ".blood/bin/blood")
    await command([blood, "--db", path.join(directory, "store"), "build", "-o", binary], path.join(repository, "client"))
    return binary
  })()
}

export async function attachDaemon(host: Awaited<ReturnType<typeof startOpenCode>>, options: Record<string, unknown>,
  env: Record<string, string> = {}) {
  const opencode = Bun.which("opencode")
  if (!opencode) throw new Error("OpenCode must be on PATH")
  const directory = daemonDirectory(host.root)
  const socket = path.join(directory, "spool.sock")
  const binary = await buildDaemon()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await Bun.write(path.join(directory, "config.json"), JSON.stringify({ ...options, opencode }))
  const logPath = path.join(directory, "daemon.log")
  const file = Bun.file(logPath)
  await Bun.write(file, "")
  await chmod(logPath, 0o600)
  const daemon = Bun.spawn([binary, "daemon", directory], {
    cwd: path.join(host.root, "home"), env: { ...host.env, ...env }, stdout: "ignore", stderr: file,
  })
  const stopOpenCode = host.stop
  host.stop = async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill()
      await daemon.exited
    }
    await stopOpenCode()
  }
  try {
    await waitFor("Spool daemon socket", async () => {
      if (daemon.exitCode !== null) throw new Error(`Spool daemon exited ${daemon.exitCode}; ${await file.text()}`)
      return openArchive(socket).catch(() => undefined)
    }, 5000, host.signal)
  } catch (error) {
    await host.stop()
    throw error
  }
  return { ...host, daemon }
}

export function daemonDirectory(root: string) { return path.join(root, "spool") }
export function socketPath(root: string) { return path.join(daemonDirectory(root), "spool.sock") }
