import { link, mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { archiveFetch, type Archive, DaemonError } from "./archive"
import { readerLink, sessionReferenceDescription, validSession, validUUID } from "./reference"
import { toolError, type Tool } from "./tools"
import { revisionPattern, verifyTranscript } from "./transcript-stream"

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

async function download(response: Response, path: string, expected: { session?: string; revision?: string }) {
  if (!response.body) throw Error("No transcript body")
  const file = await open(path, "wx", 0o600)
  const digest = new Bun.CryptoHasher("sha256")
  try {
    const receipt = await verifyTranscript(response.body, {
      update: line => { digest.update(line) },
      hex: () => digest.digest("hex"),
    }, expected, line => file.writeFile(line))
    await file.sync()
    return receipt
  } finally {
    await file.close()
  }
}

export async function saveTranscript(archive: Archive, input: unknown, signal?: AbortSignal, allowDestination = false): Promise<string> {
  if (!object(input) || Object.keys(input).some(key => key !== "session" && key !== "revision" && !(allowDestination && key === "path"))) {
    return toolError("malformed_request")
  }
  const reader = readerLink(archive, input.session)
  if (reader?.revision && input.revision !== undefined && input.revision !== reader.revision) {
    return toolError("malformed_request")
  }
  const session = reader?.session ?? input.session
  const revision = input.revision ?? reader?.revision
  if (!validSession(session) || (revision !== undefined && (typeof revision !== "string" || !revisionPattern.test(revision))) ||
      (input.path !== undefined && (typeof input.path !== "string" || !input.path.trim() || input.path.includes("\0")))) {
    return toolError("malformed_request")
  }
  const query = new URLSearchParams({ session, ...(typeof revision === "string" ? { revision } : {}) })
  const destination = typeof input.path === "string" ? resolve(input.path) : undefined
  let staging: string | undefined
  let published = false
  try {
    const response = await archiveFetch(archive, `/v1/transcript-export?${query}`, { timeout: 180_000, signal })
    if (!response.ok) {
      const code = (await response.json().catch(() => undefined))?.error?.code
      return toolError(["session_changed", "not_found", "timeline_pending"].includes(code) ? code : "export_unavailable")
    }
    // Model-initiated saves only write to a private, freshly created directory.
    const parent = destination ? dirname(destination) : tmpdir()
    staging = await mkdtemp(join(parent, ".spool-transcript-"))
    const temporary = join(staging, "transcript.ndjson")
    const slash = session.indexOf("/")
    const expectedSession = slash >= 0 && validUUID(session.slice(0, slash))
      ? session.slice(0, slash).toLowerCase() + session.slice(slash) : undefined
    const receipt = await download(response, temporary, { session: expectedSession, revision: typeof revision === "string" ? revision : undefined })
    if (destination) {
      // Same filesystem, atomic and never overwrites an existing target.
      await link(temporary, destination)
    } else {
      published = true
    }
    return JSON.stringify({ ...receipt, path: destination ?? temporary })
  } catch (error) {
    if (error instanceof DaemonError) throw error
    return toolError(object(error) && error.code === "EEXIST" ? "destination_exists" : "export_failed")
  } finally {
    if (staging && !published) await rm(staging, { recursive: true, force: true })
  }
}

export function transcriptTool(): Tool {
  return {
    name: "save_transcript",
    description: "Save a complete, verified transcript for one selected session to a private file on this machine. Includes original records and full archived renderings when present. Returns a local path, not transcript contents.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["session"],
      properties: {
        session: { type: "string", description: sessionReferenceDescription },
        revision: { type: "string", description: "If supplied, the exact current revision to save.", pattern: revisionPattern.source },
      },
    },
    run: (archive, input, context) => saveTranscript(archive, input, context.signal),
  }
}
