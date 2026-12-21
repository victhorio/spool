import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

export interface SourceConfig {
  url: string
  token: string
  sourceID: string
  cachePrefix: string
  repositoryRemote?: string
  sourceAlias?: string
}

export interface Config extends SourceConfig {
  serviceFile?: string
  opencodeUrl?: string
  opencodePassword?: string
  antigravity?: SourceConfig
}

export function validUUID(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
}

export function validSourceAlias(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.exec(value)?.[0] === value
}

function filename(value: unknown, name: string): string {
  if (typeof value !== "string" || !value) throw new Error(`Spool requires ${name}`)
  const expanded = value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value
  if (!path.isAbsolute(expanded)) throw new Error(`Spool ${name} must be an absolute path`)
  return expanded
}

function url(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`Spool requires ${name}`)
  const parsed = new URL(value)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
      (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local))) {
    throw new Error(`Spool ${name} requires HTTPS (HTTP is allowed only on loopback), without URL credentials or query parameters`)
  }
  return parsed.toString().replace(/\/$/, "")
}

export function antigravityOptions(value: unknown, primary: { sourceAlias?: unknown; tokenFile?: unknown }) {
  if (!value || typeof value !== "object" || !("sourceAlias" in value) || !validSourceAlias(value.sourceAlias) ||
      !("tokenFile" in value) || Object.keys(value).some(key => key !== "tokenFile" && key !== "sourceAlias")) {
    throw new Error("Spool antigravity requires sourceAlias and tokenFile")
  }
  const tokenFile = filename(value.tokenFile, "antigravity.tokenFile")
  if (value.sourceAlias === primary.sourceAlias || (primary.tokenFile && tokenFile === filename(primary.tokenFile, "tokenFile"))) {
    throw new Error("Antigravity needs a separate source alias and token file")
  }
  return { sourceAlias: value.sourceAlias, tokenFile }
}

export async function configureAntigravity(primary: SourceConfig, value: unknown): Promise<SourceConfig> {
  const options = antigravityOptions(value, primary)
  const source = await configure({ ...options, url: primary.url, repositoryRemote: primary.repositoryRemote })
  if (source.sourceID === primary.sourceID) throw new Error("Antigravity needs a separate Spool source")
  return source
}

export async function configure(options: Record<string, unknown>): Promise<Config> {
  const allowed = new Set(["url", "tokenFile", "serviceFile", "opencodeUrl", "opencodePasswordFile", "repositoryRemote", "sourceAlias"])
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`Unknown Spool option: ${key}`)
  const sourceAlias = options.sourceAlias
  if (sourceAlias !== undefined && !validSourceAlias(sourceAlias)) {
    throw new Error("Spool sourceAlias must match ^[a-z][a-z0-9-]{0,31}$")
  }
  const repositoryRemote = options.repositoryRemote
  if (repositoryRemote !== undefined && (typeof repositoryRemote !== "string" || !repositoryRemote || /[\s\0]/u.test(repositoryRemote) || Buffer.byteLength(repositoryRemote) > 256)) {
    throw new Error("Spool repositoryRemote must be a nonempty remote name of at most 256 bytes")
  }
  const destination = url(options.url, "url")
  const token = (await readFile(filename(options.tokenFile, "tokenFile"), "utf8")).trim()
  const match = /^spool_v1\.([0-9a-f-]+)\.[A-Za-z0-9_-]{43}$/.exec(token)
  if (!validUUID(match?.[1])) throw new Error("Spool tokenFile does not contain a valid source token")
  if (options.serviceFile !== undefined && options.opencodeUrl !== undefined) throw new Error("Choose either serviceFile or opencodeUrl")
  if ((options.opencodeUrl === undefined) !== (options.opencodePasswordFile === undefined)) throw new Error("opencodeUrl and opencodePasswordFile must be supplied together")
  const sourceID = match[1]
  return {
    url: destination,
    token,
    sourceID,
    // Source IDs are random UUIDs, so checkpoints need not depend on the URL; this
    // lets an installation change url without recapturing everything.
    cachePrefix: `v2/${sourceID}/`,
    repositoryRemote,
    sourceAlias,
    serviceFile: options.serviceFile === undefined ? undefined : filename(options.serviceFile, "serviceFile"),
    opencodeUrl: options.opencodeUrl === undefined ? undefined : url(options.opencodeUrl, "opencodeUrl"),
    opencodePassword: options.opencodePasswordFile === undefined ? undefined : (await readFile(filename(options.opencodePasswordFile, "opencodePasswordFile"), "utf8")).trim(),
  }
}
