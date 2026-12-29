import { readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { validSourceAlias, validUUID } from "../plugin/src/reference"

export interface SourceConfig {
  url: string
  token: string
  sourceID: string
  repositoryRemote?: string
  sourceAlias?: string
}

function filename(value: unknown, name: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Spool requires ${name}`)
  const expanded = value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value
  if (!path.isAbsolute(expanded)) throw new Error(`Spool ${name} must be an absolute path`)
  return expanded
}

export function archiveUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("Spool requires url")
  const parsed = new URL(value)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
      (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local))) {
    throw new Error("Spool requires HTTPS (HTTP is allowed only on loopback), without URL credentials or query parameters")
  }
  if (parsed.protocol === "http:" && parsed.hostname === "localhost") parsed.hostname = "127.0.0.1"
  return parsed.toString().replace(/\/$/, "")
}

export function antigravityOptions(value: unknown, primary: { sourceAlias?: unknown; tokenFile?: unknown }) {
  if (!value || typeof value !== "object" || !("sourceAlias" in value) || !validSourceAlias(value.sourceAlias) ||
      !("tokenFile" in value) || Object.keys(value).some(key => key !== "tokenFile" && key !== "sourceAlias" && key !== "managedDelivery")) {
    throw new Error("Spool antigravity requires sourceAlias and tokenFile")
  }
  const tokenFile = filename(value.tokenFile, "antigravity.tokenFile")
  if (value.sourceAlias === primary.sourceAlias || (primary.tokenFile && tokenFile === filename(primary.tokenFile, "tokenFile"))) {
    throw new Error("Antigravity needs a separate source alias and token file")
  }
  return { sourceAlias: value.sourceAlias, tokenFile }
}

export async function antigravityWorkspaces(paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) {
    throw new Error("Antigravity delivery needs at least one --antigravity-workspace")
  }
  const workspaces = new Set<string>()
  for (const item of paths) {
    const file = filename(item, "antigravity workspace")
    const resolved = await realpath(file)
    if (!(await stat(resolved)).isDirectory()) throw new Error(`Antigravity workspace is not a directory: ${file}`)
    workspaces.add(resolved)
  }
  return [...workspaces]
}

export async function configureAntigravity(primary: SourceConfig, value: unknown): Promise<SourceConfig> {
  const options = antigravityOptions(value, primary)
  const source = await configure({ ...options, url: primary.url, repositoryRemote: primary.repositoryRemote })
  if (source.sourceID === primary.sourceID) throw new Error("Antigravity needs a separate Spool source")
  return source
}

export async function configure(options: Record<string, unknown>): Promise<SourceConfig> {
  const allowed = new Set(["url", "tokenFile", "repositoryRemote", "sourceAlias"])
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown Spool option: ${key}`)
  const sourceAlias = options.sourceAlias
  if (sourceAlias !== undefined && !validSourceAlias(sourceAlias)) {
    throw new Error("Spool sourceAlias must match ^[a-z][a-z0-9-]{0,31}$")
  }
  const repositoryRemote = options.repositoryRemote
  if (repositoryRemote !== undefined && (typeof repositoryRemote !== "string" || !repositoryRemote || /[\s\0]/u.test(repositoryRemote) || Buffer.byteLength(repositoryRemote) > 256)) {
    throw new Error("Spool repositoryRemote must be a nonempty remote name of at most 256 bytes")
  }
  const destination = archiveUrl(options.url)
  const token = (await readFile(filename(options.tokenFile, "tokenFile"), "utf8")).trim()
  const match = /^spool_v1\.([0-9a-f-]+)\.[A-Za-z0-9_-]{43}$/.exec(token)
  if (!validUUID(match?.[1])) throw new Error("Spool tokenFile does not contain a valid source token")
  const sourceID = match[1]
  return {
    url: destination,
    token,
    sourceID,
    repositoryRemote,
    sourceAlias,
  }
}
