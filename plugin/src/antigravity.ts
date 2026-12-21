import { lstat, readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { validUUID } from "./config"
import { log, SyncError } from "./log"
import { bounded } from "./projection"
import type { Source } from "./sync"

interface Step {
  step_index: number
  type: string
  status: string
  created_at: string
  content?: string
  error?: string
  model?: string
  exit_code?: number
  tool_calls?: { name: string; args: Record<string, unknown> }[]
}

function invalid(): never { throw new SyncError("invalid_transcript", false) }

function steps(text: string) {
  if (!text.endsWith("\n")) invalid()
  const rows = new Map<number, Step>()
  const replacements = new Set<Step>()
  let last = -1
  for (const line of text.trimEnd().split("\n")) {
    let row: Step
    try { row = JSON.parse(line) } catch { invalid() }
    if (!row || !Number.isSafeInteger(row.step_index) || row.step_index < 0 ||
        typeof row.type !== "string" || typeof row.status !== "string" ||
        typeof row.created_at !== "string" || !Number.isFinite(Date.parse(row.created_at)) ||
        (row.model !== undefined && typeof row.model !== "string") ||
        (row.exit_code !== undefined && !Number.isInteger(row.exit_code)) ||
        (row.content !== undefined && typeof row.content !== "string") ||
        (row.error !== undefined && typeof row.error !== "string") ||
        (row.tool_calls !== undefined && (!Array.isArray(row.tool_calls) || row.tool_calls.some(call =>
          !call || typeof call.name !== "string" || !call.args || typeof call.args !== "object" || Array.isArray(call.args))))) invalid()
    // After a rewind agy can append a replacement user step, leaving the old branch in the file.
    // Parallel results can also arrive out of order; they don't start a new branch.
    if (row.type === "USER_INPUT" && row.step_index <= last) {
      for (const index of rows.keys()) if (index >= row.step_index) rows.delete(index)
      replacements.add(row)
      last = row.step_index
    } else if (rows.has(row.step_index)) invalid()
    last = Math.max(last, row.step_index)
    rows.set(row.step_index, row)
  }
  if (rows.get(0)?.type !== "USER_INPUT") invalid()
  // An abandoned last turn shouldn't prevent backfilling the completed ones.
  const order = [...rows.values()].sort((a, b) => a.step_index - b.step_index)
  order.length = order.findLastIndex(endsTurn) + 1
  if (!order.length) invalid()
  return { rows, order, replacements }
}

function failed(row: Step) {
  return ["ERROR", "INVALID", "CANCELED", "INTERRUPTED"].includes(row.status) || !!row.exit_code
}

function endsTurn(row: Step) {
  if (row.type === "ERROR_MESSAGE") return true
  if (row.type !== "PLANNER_RESPONSE") return false
  return failed(row) || (row.status === "DONE" && !row.tool_calls?.length && !!row.content?.trim())
}

function tool(name: string, input: object, output?: Step) {
  const state = {
    input,
    status: !output ? "unknown" : failed(output) ? "error" : output.status.toLowerCase(),
    ...(output?.content !== undefined && { content: [{ type: "text", text: output.content }] }),
    ...(output?.exit_code !== undefined && { exitCode: output.exit_code }),
    ...(output?.error && { error: output.error }),
  }
  return { type: "tool", name, state }
}

export function transcript(id: string, text: string, directory?: string) {
  const { rows, order, replacements } = steps(text)
  const rewinds: string[] = []
  const consumed = new Set<number>()
  const messages = []
  let title = ""
  let updated = -Infinity
  for (const row of order) {
    const index = row.step_index
    const created = Date.parse(row.created_at)
    updated = Math.max(updated, created)
    if (consumed.has(index)) continue
    const base = { id: `step-${index}`, time: { created } }
    if (row.type === "USER_INPUT") {
      if (replacements.has(row)) rewinds.push(base.id)
      const content = row.content ?? ""
      const requests = [...content.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)]
      if (!requests.length && content.includes("<USER_REQUEST>")) invalid()
      const prompt = requests.length ? requests.map(match => match[1]!.trim()).join("\n")
        : content.split(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/, 1)[0]!.trim()
      title ||= bounded(prompt.replace(/\s+/g, " "), 160)
      messages.push({ ...base, type: "user", text: prompt || "(attached media)" })
    } else if (row.type === "PLANNER_RESPONSE") {
      const content = []
      if (row.content) content.push({ type: "text", text: row.content })
      for (const [offset, call] of (row.tool_calls ?? []).entries()) {
        // agy's swarm plugin also uses the step slot: a missing result must not shift its siblings.
        const result = rows.get(index + 1 + offset)
        const output = result?.type === "GENERIC" ? result : undefined
        if (output) consumed.add(output.step_index)
        content.push(tool(call.name, call.args, output))
      }
      messages.push({ ...base, type: "assistant", agent: "Antigravity", ...(row.model && { model: row.model }), content,
        ...(failed(row) && { error: row.error ?? row.status }) })
    } else if (row.type === "GENERIC") {
      messages.push({ ...base, type: "assistant", agent: "Antigravity", content: [tool("Tool result", {}, row)] })
    } else {
      messages.push({ ...base, type: "system", description: row.type === "ERROR_MESSAGE" ? "Error" : "Context",
        text: row.content ?? row.error ?? row.type, status: row.status })
    }
  }
  const info = { id, title: title || "Antigravity session", location: { directory },
    time: { created: Date.parse(rows.get(0)!.created_at), updated } }
  return { info, messages, rewinds }
}

async function stamp(file: string, directory?: string) {
  const stat = await lstat(file)
  if (!stat.isFile()) invalid()
  if (stat.size > 16 * 1024 * 1024) throw new SyncError("file_too_large", false)
  return JSON.stringify([stat.ino, stat.size, stat.mtimeMs, directory])
}

export class Antigravity implements Source {
  readonly format = "antigravity.v1"
  readonly version = "unknown" // The log doesn't record the CLI version that produced it.
  readonly scanInterval = 120_000
  private readonly directories = new Map<string, string | undefined>()
  private historyStamp?: string

  constructor(private readonly root = path.join(homedir(), ".gemini/antigravity-cli")) {}

  private file(id: string) {
    return path.join(this.root, "brain", id, ".system_generated/logs/transcript_full.jsonl")
  }

  private async workspaces() {
    const file = path.join(this.root, "history.jsonl")
    const current = await stamp(file)
    if (current === this.historyStamp) return
    const history = await readFile(file, "utf8")
    this.directories.clear()
    for (const line of history.split("\n")) {
      if (!line) continue
      try {
        const { conversationId: id, workspace } = JSON.parse(line)
        if (!validUUID(id) || typeof workspace !== "string" || !path.isAbsolute(workspace)) continue
        const ambiguous = this.directories.has(id) && this.directories.get(id) !== workspace
        this.directories.set(id, ambiguous ? undefined : workspace)
      } catch { /* History is optional; a partial line cannot identify a workspace. */ }
    }
    this.historyStamp = current
  }

  async *list(signal: AbortSignal) {
    const entries = await readdir(path.join(this.root, "brain"), { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return []
      throw error
    })
    await this.workspaces().catch(() => {})
    for (const entry of entries) {
      if (signal.aborted) return
      const id = entry.name
      if (!entry.isDirectory() || !validUUID(id)) continue
      try {
        yield { id, stamp: await stamp(this.file(id), this.directories.get(id)) }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          log("antigravity_unreadable", { session_id: id, code: error instanceof SyncError ? error.code : "read_failed" })
        }
      }
    }
  }

  async read(id: string) {
    const file = this.file(id)
    const directory = this.directories.get(id)
    try {
      const before = await stamp(file, directory)
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file))
      if (before !== await stamp(file, directory)) throw new SyncError("transcript_changing", false)
      return { ...transcript(id, text, directory), stamp: before }
    } catch (error) {
      if (error instanceof SyncError) throw error
      throw new SyncError("transcript_unreadable", false)
    }
  }
}
