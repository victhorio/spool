import type { Archive } from "./archive"
import { toolError } from "./tools"

export function validUUID(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)
}

export function validSourceAlias(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.exec(value)?.[0] === value
}

export const sessionReferenceDescription = "Spool reference such as `0/39501`, reader link, or native ID (optionally prefixed by `machine/`)."

export function validCompactSession(value: unknown): value is string {
  if (typeof value !== "string") return false
  const match = /^(0|[1-9][0-9]{0,9})\/([1-9][0-9]{0,18})$/.exec(value)
  return match !== null && match[0] === value &&
    Number(match[1]) <= 2_147_483_647 && BigInt(match[2]!) <= 9_223_372_036_854_775_807n
}

/** A native ID, optionally qualified by a source alias or UUID. */
export function validNativeSession(value: unknown, qualifiedOnly = false): value is string {
  if (typeof value !== "string" || !value || value.includes("\0")) return false
  const slash = value.indexOf("/")
  if (slash < 0) return !qualifiedOnly && Buffer.byteLength(value) <= 512
  const source = value.slice(0, slash)
  const id = value.slice(slash + 1)
  return (validSourceAlias(source) || validUUID(source)) &&
    !!id && Buffer.byteLength(id) <= 512
}

export function validSession(value: unknown): value is string {
  return validCompactSession(value) || validNativeSession(value)
}

export type ReaderLink = { session: string; index?: number; revision?: string; entry?: string; passage?: string; unverifiedPassage: boolean }

/** The session reference and evidence coordinates in a reader link. */
export function readerLink(archive: Archive, value: unknown): ReaderLink | undefined {
  const prefix = `${archive.url}/sessions/`
  if (typeof value !== "string" || !value.startsWith(prefix)) return
  try {
    const url = new URL(value)
    const base = new URL(prefix).pathname
    if (!url.pathname.startsWith(base)) return
    const index = /^#([1-9][0-9]*)$/.exec(url.hash)?.[1]
    const revision = url.searchParams.get("revision")
    const entry = url.searchParams.get("entry")
    return {
      session: url.pathname.slice(base.length).split("/").map(decodeURIComponent).join("/"),
      ...(index ? { index: Number(index) } : {}),
      ...(revision ? { revision } : {}),
      ...(entry ? { entry } : {}),
      passage: url.searchParams.get("passage") ?? undefined,
      unverifiedPassage: ["kind", "part", "offset"].some(key => url.searchParams.has(key)),
    }
  } catch { return }
}

/** Ambiguity candidates must identify individual sessions. */
export function ambiguous(status: number, error: Record<string, unknown>, unavailable: string): string {
  const { candidates, more } = error
  if (status !== 409 || !Array.isArray(candidates) || candidates.length < 1 || candidates.length > 10 ||
      !candidates.every((candidate: unknown) => validCompactSession(candidate) || validNativeSession(candidate, true)) ||
      typeof more !== "boolean") return toolError(unavailable)
  return toolError("ambiguous_session", { candidates, more })
}
