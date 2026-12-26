import { homedir } from "node:os"
import path from "node:path"

export interface Archive {
  url: string
  fetch: (route: string, init: RequestInit) => Promise<Response>
}

export function archiveFetch(archive: Archive, path: string, init: RequestInit & { timeout: number }): Promise<Response> {
  const { timeout, signal, ...rest } = init
  return archive.fetch(path, {
    ...rest,
    signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
  })
}

export const daemonSocket = () => path.join(homedir(), ".config", "spool", "spool.sock")

const daemonErrors = {
  daemon_unavailable: "Spool’s background service is unavailable. Ask the user to check it.",
  daemon_busy: "Spool’s background service is busy. Try again shortly.",
}

export class DaemonError extends Error {
  constructor(readonly code: keyof typeof daemonErrors) {
    super(daemonErrors[code])
  }
}

export function daemonFailure(error: unknown): string | undefined {
  if (error instanceof DaemonError) return JSON.stringify({ error: { code: error.code, message: error.message } })
}

async function local(socket: string, route: string, init: RequestInit): Promise<Response> {
  const response = await fetch(`http://spool${route}`, { ...init, unix: socket, redirect: "error", credentials: "omit" })
    .catch((error: { code?: string }) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") throw new DaemonError("daemon_unavailable")
      throw error
    })
  if (response.headers.get("spool-daemon-busy") === "true") throw new DaemonError("daemon_busy")
  return response
}

function socketArchive(socket: string, url = ""): Archive {
  const archive: Archive = { url, async fetch(route, init) {
    const response = await local(socket, route, init)
    const reader = response.headers.get("spool-reader-url")
    if (reader) archive.url = reader
    return response
  } }
  return archive
}

export async function openArchive(socket: string, signal?: AbortSignal): Promise<Archive> {
  const status = await local(socket, "/local/status", {
    signal: AbortSignal.any([AbortSignal.timeout(2_000), ...(signal ? [signal] : [])]),
  })
  const result = await status.json()
  if (!status.ok || typeof result?.url !== "string") throw new DaemonError("daemon_unavailable")
  return socketArchive(socket, result.url)
}

export async function archiveForInput(socket: string, input: unknown, signal?: AbortSignal): Promise<Archive> {
  // Only reader links need the configured origin before the archive call.
  const session = input && typeof input === "object" && "session" in input ? input.session : undefined
  if (typeof session === "string" && /^https?:\/\//.test(session)) return openArchive(socket, signal)
  return socketArchive(socket)
}

export async function repair(socket: string): Promise<void> {
  const response = await local(socket, "/local/repair", { method: "POST", signal: AbortSignal.timeout(2_000) })
  if (!response.ok) throw new Error("Could not queue Spool’s repair.")
}

/** The UTF-8 body, or undefined once it exceeds `limit` bytes. */
export async function boundedText(response: Response, limit: number): Promise<string | undefined> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) return undefined
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
}
