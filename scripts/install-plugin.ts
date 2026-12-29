// Installs the machine service and pins the thin OpenCode plugin to this commit.
// Usage: bun run install-plugin [--url …] [--token-file …]
// [--source-alias …] [--antigravity ALIAS | --no-antigravity] [--allow-remote-starts]
// [--allow-antigravity-delivery | --no-antigravity-delivery] [--antigravity-workspace ROOT …] [--dry-run].
// Without a token file, it logs the machine in: the owner approves it in the reader.

import { existsSync } from "node:fs"
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import { Service } from "@opencode/client/service"
import { DeviceLoginError, deviceLogin } from "./device-login"
import { buildAgyMcp } from "./build-agy-mcp"
import { antigravityOptions, antigravityWorkspaces, archiveUrl, configure, configureAntigravity } from "./client-config"
import { restartLaunchAgent } from "./launch-agent"
import { openArchive } from "../plugin/src/archive"
import { validSourceAlias } from "../plugin/src/reference"

type Entry = string | { package: string; options?: Record<string, unknown> }

const repository = path.resolve(import.meta.dir, "..")
const home = homedir()
const spoolDirectory = path.join(home, ".config", "spool")
const spoolConfig = path.join(spoolDirectory, "config.json")
const socket = path.join(spoolDirectory, "spool.sock")
const marker = path.join(spoolDirectory, "allow-remote-starts")
const agyMarker = path.join(spoolDirectory, "allow-antigravity-delivery")
const label = "app.spool.daemon"
const { values: flags } = parseArgs({
  options: {
    url: { type: "string" },
    "token-file": { type: "string" },
    "source-alias": { type: "string" },
    antigravity: { type: "string" },
    "no-antigravity": { type: "boolean" },
    "allow-antigravity-delivery": { type: "boolean" },
    "no-antigravity-delivery": { type: "boolean" },
    "antigravity-workspace": { type: "string", multiple: true },
    "allow-remote-starts": { type: "boolean" },
    "dry-run": { type: "boolean" },
  },
})

function fail(message: string): never {
  console.error(`install-plugin: ${message}`)
  process.exit(1)
}

async function git(...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd: repository, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) fail(`git ${args[0]} failed: ${stderr.trim()}`)
  return stdout.trim()
}

const expand = (file: string) => (file.startsWith("~/") ? path.join(homedir(), file.slice(2)) : file)

// The installed commit must be fetchable, and must be what this checkout contains.
const remote = await git("remote", "get-url", "origin")
const slug = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote)?.[1] ?? fail(`origin is not a GitHub repository: ${remote}`)
if (await git("status", "--porcelain", "--", "plugin", "client", "scripts/spool-agy-mcp.ts", "scripts/build-agy-mcp.ts")) {
  fail("commit changes to the plugin, daemon and Antigravity MCP server before installing")
}
const commit = await git("rev-parse", "HEAD")
await git("fetch", "--quiet", "origin")
if (!(await git("branch", "--remotes", "--contains", commit, "--list", "origin/*"))) fail(`commit ${commit.slice(0, 12)} is not on GitHub; push it first`)
const spec = `github:${slug}#${commit}::path:plugin`

const directory = process.env.OPENCODE_CONFIG_DIR ??
  path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode")
if (existsSync(path.join(directory, "opencode.jsonc"))) fail(`${directory}/opencode.jsonc exists; add the plugin there by hand: ${spec}`)
const file = path.join(directory, "opencode.json")
const config: { plugins?: Entry[] } & Record<string, unknown> = existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : {}
const plugins = config.plugins ?? []
if (!Array.isArray(plugins)) fail(`${file} has a non-array plugins value`)

const name = (entry: Entry) => (typeof entry === "string" ? entry : entry.package)
const repo = slug.toLowerCase()
const gitSpec = (entry: Entry) => [`github:${repo}`, `github.com/${repo}`, `github.com:${repo}`]
  .some((prefix) => name(entry).toLowerCase().replace(/\.git(?=[#:]|$)/, "").includes(prefix))

// Earlier installations are Git specs for this repository or local plugin directories.
async function spool(entry: Entry): Promise<boolean> {
  if (gitSpec(entry)) return true
  const local = name(entry).startsWith("file://") ? fileURLToPath(name(entry)) : expand(name(entry))
  if (!local.startsWith("/") && !local.startsWith(".")) return false
  const manifest = path.join(path.resolve(directory, local), "package.json")
  return existsSync(manifest) && JSON.parse(await readFile(manifest, "utf8")).name === "@spool/opencode"
}
const previous: Entry[] = []
for (const entry of plugins) if (await spool(entry)) previous.push(entry)
const configured = previous.find((item) => typeof item === "object")
const existing: Record<string, unknown> = existsSync(spoolConfig) ? JSON.parse(await readFile(spoolConfig, "utf8")) : {}
// Import old installation settings once. The plugin itself never reads the old options.
const old = typeof configured === "object" ? configured.options ?? {} : {}
const kept: Record<string, unknown> = {}
for (const key of ["url", "tokenFile", "sourceAlias", "antigravity", "repositoryRemote"]) {
  if (key in existing) kept[key] = existing[key]
  else if (key in old) kept[key] = old[key]
}
const options: Record<string, unknown> = {
  ...kept,
  ...(flags.url ? { url: flags.url } : {}),
  ...(flags["token-file"] ? { tokenFile: flags["token-file"] } : {}),
  ...(flags["source-alias"] ? { sourceAlias: flags["source-alias"] } : {}),
}
if (typeof options.url !== "string") fail("no Spool url configured; pass --url")
let server: string
try { server = archiveUrl(options.url) }
catch (error) { fail((error as Error).message) }
options.tokenFile ??= "~/.config/spool/source.token"
if (typeof options.tokenFile !== "string") fail("tokenFile must be a path")
if (flags["no-antigravity"]) {
  if (flags.antigravity !== undefined) fail("choose --antigravity or --no-antigravity")
  delete options.antigravity
}
const alias = flags.antigravity
if (alias !== undefined) {
  options.antigravity ??= { sourceAlias: alias, tokenFile: "~/.config/spool/antigravity.token" }
}
const { antigravity, ...primary } = options
let agy
try {
  if (antigravity !== undefined) agy = antigravityOptions(antigravity, { sourceAlias: options.sourceAlias, tokenFile: options.tokenFile })
} catch (error) { fail((error as Error).message) }
if (agy && alias !== undefined && agy.sourceAlias !== alias) fail("Antigravity source aliases are permanent; use the existing alias")
const enableAgy = flags["allow-antigravity-delivery"]
const disableAgy = flags["no-antigravity-delivery"] || flags["no-antigravity"]
if (enableAgy && disableAgy) fail("choose whether to enable or disable Antigravity delivery")
if (enableAgy && !agy) fail("enable Antigravity sync before allowing delivery: pass --antigravity ALIAS")
const hadAgyMarker = await lstat(agyMarker).catch(error => {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  return undefined
})
const agyMcp = path.join(spoolDirectory, "spool-agy-mcp")
const workspaceFlags = flags["antigravity-workspace"]
let managedDelivery
if (agy && !disableAgy && (enableAgy || hadAgyMarker)) {
  if (hadAgyMarker && !hadAgyMarker.isFile()) fail(`${agyMarker} must be a regular file`)
  const executable = Bun.which("agy") ?? fail("Antigravity delivery requires agy on PATH")
  const previousDelivery = (antigravity as { managedDelivery?: { workspaces?: unknown } }).managedDelivery
  const saved = previousDelivery?.workspaces
  try {
    // Only newly approved paths can resolve to a different directory.
    const workspaces = workspaceFlags ? await antigravityWorkspaces(workspaceFlags) : saved
    if (!Array.isArray(workspaces) || !workspaces.length ||
        !workspaces.every(item => typeof item === "string" && path.isAbsolute(item) && path.normalize(item) === item)) {
      fail("Antigravity delivery needs at least one --antigravity-workspace")
    }
    managedDelivery = {
      executable: await realpath(executable),
      mcpExecutable: agyMcp,
      workspaces,
    }
  } catch (error) { fail((error as Error).message) }
} else if (workspaceFlags) {
  fail("--antigravity-workspace requires Antigravity delivery; pass --allow-antigravity-delivery")
}
const opencode = Bun.which("opencode") ?? fail("OpenCode is not installed on PATH")
if (process.platform !== "darwin" || process.arch !== "arm64") fail("Spool's daemon requires Apple Silicon macOS")
if (Buffer.byteLength(socket) >= 104) fail(`Unix socket path is too long: ${socket}`)
if (!flags["dry-run"] && typeof old.url === "string" && await Service.discover()) {
  fail("Stop the OpenCode service when it is idle before replacing the old Spool collector: opencode service stop")
}
if (disableAgy && !flags["dry-run"]) await rm(agyMarker, { force: true })

async function ensureToken(file: string, alias: unknown): Promise<void> {
  if (!path.isAbsolute(expand(file))) fail("token file must be an absolute path or start with ~/")
  if (existsSync(expand(file))) return
  if (!validSourceAlias(alias)) fail(`${file} does not exist; pass --source-alias to log this machine in`)
  if (flags["dry-run"]) console.log(`Would log in as ${alias} and save the token to ${file}`)
  else await login(server, alias, expand(file))
}

await ensureToken(options.tokenFile, options.sourceAlias)
if (agy) {
  if (alias !== undefined) console.log("Antigravity sync includes existing and future CLI conversations and tool output on this machine.")
  await ensureToken(agy.tokenFile, agy.sourceAlias)
  if (!flags["dry-run"]) {
    try { await configureAntigravity(await configure(primary), agy) }
    catch (error) { fail((error as Error).message) }
  }
}

// The token file is created before the login, so the token, which the server
// issues only once, has somewhere to go; "wx" never replaces an existing file.
async function login(server: string, alias: string, file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const handle = await open(file, "wx", 0o600)
  let token: string
  try {
    token = await deviceLogin(server, alias, (code, page) => {
      console.log(`To log in this machine as ${alias}, open\n\n  ${page}\n\nand enter code ${code}. Waiting for approval…`)
    })
  } catch (error) {
    await handle.close()
    await rm(file, { force: true })
    if (error instanceof DeviceLoginError) fail(`login failed: ${error.message}`)
    throw error
  }
  try {
    await handle.writeFile(`${token}\n`)
    await handle.close()
  } catch (error) {
    const source = token.split(".")[1]
    fail(`logged in as source ${source}, but could not save the token (${error}); have an operator run \`spool-server source rotate ${source}\` and save the new token to ${file}`)
  }
  console.log(`Logged in; saved the token to ${file}`)
}

const entry = { package: spec }
const index = plugins.findIndex((item) => previous.includes(item))
const next = plugins.filter((item) => !previous.includes(item))
next.splice(index < 0 ? next.length : index, 0, entry)
config.plugins = next
for (const item of previous) console.log(`Replacing ${name(item)}`)
console.log(`${flags["dry-run"] ? "Would write" : "Writing"} ${JSON.stringify(entry, null, 2)}\nto ${file}`)
if (flags["dry-run"] && flags["allow-remote-starts"]) console.log(`Would enable remote starts by creating ${marker}`)
if (flags["dry-run"]) {
  if (managedDelivery) console.log(`Would install ${agyMcp} and enable Antigravity delivery for:\n${managedDelivery.workspaces.map(workspace => `  ${workspace}`).join("\n")}`)
  if (disableAgy && hadAgyMarker) console.log(`Would disable Antigravity delivery by removing ${agyMarker}`)
  console.log(`Would install and start ${label} using ${spoolConfig}`)
  process.exit(0)
}

const blood = Bun.which("blood") ?? path.join(home, ".blood", "bin", "blood")
if (!existsSync(blood)) fail("install Blood 0.0.22 before running this installer")
const compiler = Bun.spawnSync([blood, "--version"])
if (compiler.exitCode !== 0 || !compiler.stdout.toString().startsWith("blood 0.0.22 ")) fail("Spool requires Blood 0.0.22")
await mkdir(spoolDirectory, { recursive: true, mode: 0o700 })
await chmod(spoolDirectory, 0o700)
const executable = path.join(spoolDirectory, "spool")
const staging = `${executable}.${process.pid}`
const stagingConfig = `${spoolConfig}.${process.pid}`
const stagingMcp = `${agyMcp}.${process.pid}`
const verified = await configure(primary)
const settings = {
  url: verified.url, tokenFile: await realpath(expand(String(options.tokenFile))), sourceAlias: verified.sourceAlias, opencode,
  repositoryRemote: verified.repositoryRemote,
  ...(agy ? { antigravity: { ...agy, tokenFile: await realpath(agy.tokenFile), managedDelivery } } : {}),
}
try {
  const build = Bun.spawn([blood, "build", "-o", staging], {
    cwd: path.join(repository, "client"), stdout: "inherit", stderr: "inherit",
  })
  if (await build.exited !== 0) throw new Error("could not build the Spool daemon")
  if (managedDelivery) await buildAgyMcp(stagingMcp)
  await writeFile(stagingConfig, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" })
  const checked = Bun.spawnSync([staging, "check-config", stagingConfig], { stderr: "pipe" })
  if (checked.exitCode !== 0) throw new Error(checked.stderr.toString().trim() || "the Spool daemon rejected its configuration")
  if (managedDelivery) await rename(stagingMcp, agyMcp)
  await rename(staging, executable)
  await rename(stagingConfig, spoolConfig)
} catch (error) {
  console.error(`install-plugin: ${(error as Error).message}`)
  process.exitCode = 1
} finally {
  await Promise.all([rm(staging, { force: true }), rm(stagingConfig, { force: true }), rm(stagingMcp, { force: true })])
}
if (process.exitCode) process.exit(process.exitCode)

// Replace atomically: OpenCode watches this file and reloads on change. A symlinked
// configuration keeps its link; the file it points to is replaced.
await mkdir(directory, { recursive: true })
const target = existsSync(file) ? await realpath(file) : file
const mode = existsSync(target) ? (await stat(target)).mode & 0o777 : 0o600
await replace(target, `${JSON.stringify(config, null, 2)}\n`, mode)

async function replace(target: string, content: string, mode: number) {
  const temporary = `${target}.spool-${process.pid}`
  try {
    await writeFile(temporary, content, { mode, flag: "wx" })
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
}
async function allow(file: string) {
  try {
    await writeFile(file, "", { flag: "wx", mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    if (!(await lstat(file)).isFile()) fail(`${file} must be a regular file`)
  }
}
if (flags["allow-remote-starts"]) {
  await allow(marker)
  console.log(`Remote starts enabled. Any valid Spool source can start in a directory accessible to this user. Remove ${marker} to disable.`)
}
if (enableAgy) {
  await allow(agyMarker)
  console.log(`Antigravity delivery enabled for trusted workspaces. Remove ${agyMarker} to disable.`)
}
const agents = path.join(home, "Library", "LaunchAgents")
await mkdir(agents, { recursive: true })
const plist = path.join(agents, `${label}.plist`)
const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const string = (value: string) => `<string>${escape(value)}</string>`
const variables = Object.fromEntries(["PATH", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "OPENCODE_CONFIG_DIR"]
  .flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []))
await replace(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(label)}
  <key>ProgramArguments</key><array>${[executable, "daemon", spoolDirectory].map(string).join("")}</array>
  <key>WorkingDirectory</key>${string(home)}
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>${Object.entries(variables).map(([key, value]) => `<key>${key}</key>${string(value)}`).join("")}</dict>
  <key>StandardErrorPath</key>${string(path.join(spoolDirectory, "daemon.log"))}
</dict>
</plist>
`, 0o600)
const logs = path.join(spoolDirectory, "daemon.log")
try {
  await restartLaunchAgent(`gui/${process.getuid!()}`, label, plist)
} catch (error) {
  fail(`${(error as Error).message}. Check ${logs}`)
}
const readiness = AbortSignal.timeout(10_000)
while (!readiness.aborted) {
  const active = await openArchive(socket, readiness).catch(() => undefined)
  if (active?.url === settings.url) break
  await delay(150, undefined, { signal: readiness }).catch(() => {})
}
if (readiness.aborted) fail(`${label} did not answer on ${socket}. Check ${logs}`)
console.log(`Spool is running and starts at login. Logs: ${logs}`)
