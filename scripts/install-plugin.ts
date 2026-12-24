// Points the global OpenCode configuration at this checkout's commit of the Spool
// plugin, pinned by full hash. OpenCode installs the package itself, so the checkout
// is not used after this. Usage: bun run install-plugin [--url …] [--token-file …]
// [--source-alias …] [--antigravity ALIAS | --no-antigravity] [--allow-remote-starts] [--dry-run].
// Without a token file, it logs the machine in: the owner approves it in the reader.

import { existsSync } from "node:fs"
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { DeviceLoginError, deviceLogin } from "./device-login"
import { antigravityOptions, configure, configureAntigravity, validSourceAlias } from "../plugin/src/config"
import { remoteStartMarker, remoteStartsEnabled } from "../plugin/src/remote-starts"

type Entry = string | { package: string; options?: Record<string, unknown> }

const repository = path.resolve(import.meta.dir, "..")
const { values: flags } = parseArgs({
  options: {
    url: { type: "string" },
    "token-file": { type: "string" },
    "source-alias": { type: "string" },
    antigravity: { type: "string" },
    "no-antigravity": { type: "boolean" },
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
if (await git("status", "--porcelain", "--", "plugin")) fail("plugin/ has uncommitted changes, which would not be installed")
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
const kept: Record<string, unknown> = typeof configured === "object" ? { ...configured.options } : {}
const options: Record<string, unknown> = {
  ...kept,
  ...(flags.url ? { url: flags.url } : {}),
  ...(flags["token-file"] ? { tokenFile: flags["token-file"] } : {}),
  ...(flags["source-alias"] ? { sourceAlias: flags["source-alias"] } : {}),
}
if (typeof options.url !== "string") fail("no Spool url configured; pass --url")
const url = URL.parse(options.url)
if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
  fail(`url must be an HTTPS URL: ${options.url}`)
}
const server = url.toString().replace(/\/$/, "")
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

async function ensureToken(file: string, alias: unknown): Promise<void> {
  if (!path.isAbsolute(expand(file))) fail("token file must be an absolute path or start with ~/")
  if (existsSync(expand(file))) return
  if (!validSourceAlias(alias)) fail(`${file} does not exist; pass --source-alias to log this machine in`)
  if (flags["dry-run"]) console.log(`Would log in as ${alias} and save the token to ${file}`)
  else await login(server, alias, expand(file))
}

await ensureToken(options.tokenFile, options.sourceAlias)
if (agy && alias !== undefined) {
  console.log("Antigravity sync includes existing and future CLI conversations and tool output on this machine.")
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

const entry = { package: spec, options }
const index = plugins.findIndex((item) => previous.includes(item))
const next = plugins.filter((item) => !previous.includes(item))
next.splice(index < 0 ? next.length : index, 0, entry)
config.plugins = next
for (const item of previous) console.log(`Replacing ${JSON.stringify(item)}`)
console.log(`${flags["dry-run"] ? "Would write" : "Writing"} ${JSON.stringify(entry, null, 2)}\nto ${file}`)
if (flags["dry-run"] && flags["allow-remote-starts"]) console.log(`Would enable remote starts by creating ${remoteStartMarker()}`)
if (flags["dry-run"]) process.exit(0)

// Replace atomically: OpenCode watches this file and reloads on change. A symlinked
// configuration keeps its link; the file it points to is replaced.
await mkdir(directory, { recursive: true })
const target = existsSync(file) ? await realpath(file) : file
const temporary = `${target}.spool-${process.pid}`
const mode = existsSync(target) ? (await stat(target)).mode & 0o777 : 0o600
try {
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode })
  await rename(temporary, target)
} finally {
  await rm(temporary, { force: true })
}
if (flags["allow-remote-starts"]) {
  const marker = remoteStartMarker()
  await mkdir(path.dirname(marker), { recursive: true, mode: 0o700 })
  try {
    await writeFile(marker, "", { flag: "wx", mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    if (!await remoteStartsEnabled()) fail(`${marker} must be a regular file`)
  }
  console.log(`Remote starts enabled. Any valid Spool source can start in a directory accessible to this user. Remove ${marker} to disable.`)
}
console.log("OpenCode installs the package in the background and reloads the plugin; `opencode plugin list` shows it once loaded.")
