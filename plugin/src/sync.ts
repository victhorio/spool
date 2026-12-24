import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { Plugin } from "@opencode/plugin"
import { archiveFetch } from "./archive"
import type { SourceConfig } from "./config"
import { SourceError, SyncError, errorCode, log } from "./log"
import { projectRetrieval, type Transcript } from "./projection"
import { resolveRepository } from "./repository"

interface Checkpoint {
  revision: string | null
  hashes: Record<string, string>
  projectionVersion?: 1 | 2
  infoHash?: string
  stamp?: string
  snapshotHash?: string
  directory?: string
  repository?: string | null
  remote?: string
}
interface Inventory { sessions: { session_id: string; revision: string; deleted: boolean }[]; next_cursor: string | null }

/** Conflicts the archive reports by code; others are logged by status. */
const conflicts = ["revision_conflict", "source_alias_conflict", "source_alias_mismatch"]

export function digest(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex") }

function checkpoint(value: unknown): Checkpoint | undefined {
  if (!value || typeof value !== "object" || !("revision" in value) || (typeof value.revision !== "string" && value.revision !== null) || !("hashes" in value)) return undefined
  const hashes = value.hashes
  if (!hashes || typeof hashes !== "object" || Array.isArray(hashes) || !Object.values(hashes).every((hash) => typeof hash === "string")) return undefined
  return value as Checkpoint
}

export interface Source {
  format: "opencode.v2" | "antigravity.v1"
  version: string
  scanInterval?: number
  list(signal: AbortSignal): AsyncIterable<{ id: string; stamp: string }>
  read(id: string): Promise<(Transcript & { stamp?: string; rewinds?: string[] }) | undefined>
  reset?(): void
}

/** One independent upload queue per source. Only the OpenCode source gets events. */
export class Sync {
  private readonly dirty = new Set<string>()
  private readonly backfill = new Set<string>()
  private readonly activity = new Map<string, number>()
  private readonly revisions = new Map<string, string | null>()
  private readonly purged = new Set<string>()
  private wake?: () => void
  private reconcileRequested = true
  private repairRequested = false
  private sourceRegistered = false
  private failures = 0
  private operation = "inventory_read"
  private nextScan = Infinity
  private readonly stamps = new Map<string, string>()

  constructor(
    private readonly config: SourceConfig,
    private readonly source: Source,
    private readonly signal: AbortSignal,
    private readonly context: () => Plugin.Context,
  ) {}

  refresh(): void {
    this.reconcileRequested = true
    this.wake?.()
  }

  repair(): void {
    this.repairRequested = true
    this.wake?.()
  }

  mark(id: string, removed: boolean): void {
    if (removed) {
      this.dirty.delete(id)
      this.backfill.delete(id)
      this.activity.delete(id)
      return
    }
    if (this.purged.has(id)) return
    this.dirty.add(id)
    this.activity.set(id, Date.now())
    this.wake?.()
  }

  private async request<T>(route: string, init?: RequestInit): Promise<T> {
    const response = await archiveFetch(this.config, `/v1/sync/${route}`, {
      ...init, headers: { "content-type": "application/json" }, timeout: 30_000, signal: this.signal,
    })
    const result = await response.json().catch(() => ({})) as { error?: { code?: unknown; current_revision?: string | null } }
    if (response.ok) return result as T
    if (response.status === 401 || response.status === 403) throw new SourceError(`http_${response.status}`)
    const code = result?.error?.code
    const conflict = response.status === 409 && typeof code === "string" && conflicts.includes(code) ? code : undefined
    throw new SyncError(
      conflict ?? (response.status === 410 ? "purged" : `http_${response.status}`),
      conflict === "revision_conflict" || response.status === 429 || response.status >= 500,
      result?.error?.current_revision,
    )
  }

  private async inventory(): Promise<void> {
    this.revisions.clear()
    let cursor: string | null = null
    do {
      this.operation = "inventory_read"
      const inventory: Inventory = await this.request(`sessions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`)
      for (const item of inventory.sessions) {
        this.revisions.set(item.session_id, item.revision)
        if (item.deleted) this.purged.add(item.session_id)
      }
      cursor = inventory.next_cursor
    } while (cursor && !this.signal.aborted)
    this.stamps.clear()
  }

  private async scan(full: boolean): Promise<void> {
    const ctx = this.context()
    let queued = 0
    this.operation = "session_list"
    for await (const { id, stamp } of this.source.list(this.signal)) {
      if (this.signal.aborted) return
      if (this.purged.has(id)) {
        this.mark(id, true)
        continue
      }
      if (!full && this.stamps.get(id) === stamp) continue
      // Only a changed file or an explicit repair needs to retry a bad transcript.
      if (this.source.scanInterval) this.stamps.set(id, stamp)
      const revision = this.revisions.get(id) ?? null
      this.revisions.set(id, revision)
      const saved = await this.checkpoint(ctx, id)
      if (full || !revision || saved?.revision !== revision || saved.projectionVersion !== 2 ||
          (saved.stamp ?? saved.infoHash) !== stamp || saved.remote !== this.config.repositoryRemote) {
        this.backfill.add(id)
        queued++
      }
      this.operation = "session_list"
    }
    if (this.source.scanInterval) this.nextScan = Date.now() + this.source.scanInterval
    if (queued || !this.source.scanInterval) log("reconciled", { full, queued, format: this.source.format })
  }

  private async checkpoint(ctx: Plugin.Context, id: string): Promise<Checkpoint | undefined> {
    this.operation = "checkpoint_read"
    return checkpoint(await ctx.storage.get(`${this.config.cachePrefix}${id}`))
  }

  private async capture(id: string): Promise<void> {
    const ctx = this.context()
    const key = `${this.config.cachePrefix}${id}`
    const saved = await this.checkpoint(ctx, id)
    const base = this.revisions.has(id) ? this.revisions.get(id)! : saved?.revision ?? null
    const known = saved?.revision === base && saved.projectionVersion === 2 ? saved.hashes : undefined
    this.operation = "session_export"
    const transcript = await this.source.read(id)
    if (!transcript) return
    const { stamp } = transcript
    // Exported session location is historical session metadata, unlike the active plugin Location.
    const directory = transcript.info.location.directory ?? ""
    const previousRepository = typeof saved?.repository === "string" && saved.repository.length > 0 &&
      !saved.repository.includes("\0") && Buffer.byteLength(saved.repository) <= 1024 ? saved.repository : null
    const repository = await resolveRepository(directory, this.config.repositoryRemote) ?? previousRepository
    const capturedIdentity = { directory, repository, ...(this.config.repositoryRemote ? { remote: this.config.repositoryRemote } : {}) }
    if (saved?.directory !== directory || saved.repository !== repository || saved.remote !== this.config.repositoryRemote) {
      // Keep observed identity even if upload fails and the checkout disappears before a retry/restart.
      this.operation = "checkpoint_write"
      const { remote: _remote, ...previous } = saved ?? {}
      await ctx.storage.set(key, { ...previous, revision: saved?.revision ?? base, hashes: saved?.hashes ?? {}, ...capturedIdentity })
    }
    if (this.dirty.has(id)) return
    const hashes: Record<string, string> = Object.create(null)
    const upserts = transcript.messages.filter((message) => {
      hashes[message.id] = digest(message)
      return hashes[message.id] !== known?.[message.id]
    })
    const infoHash = digest(transcript.info)
    const snapshotHash = digest([infoHash, transcript.messages.map((message) => [message.id, hashes[message.id]]), repository])
    if (known && saved?.snapshotHash === snapshotHash) {
      if (stamp && saved.stamp !== stamp) await ctx.storage.set(key, { ...saved, ...capturedIdentity, stamp })
      return
    }
    this.operation = "snapshot_upload"
    const snapshot = {
      base_revision: base,
      format: this.source.format,
      upstream_version: this.source.version,
      collector_version: "0.1.0",
      captured_at: new Date().toISOString(),
      info: transcript.info,
      message_order: transcript.messages.map((message) => message.id),
      rewinds: transcript.rewinds,
      upsert_messages: upserts,
      retrieval: projectRetrieval(transcript, upserts, repository),
    }
    let body = JSON.stringify(snapshot)
    // An optional outline must never push a previously valid capture over the upload limit.
    const limit = 64 * 1024 * 1024
    if (body.length > limit / 3 && Buffer.byteLength(body) > limit) {
      for (const message of snapshot.retrieval.messages) delete message.outline
      body = JSON.stringify(snapshot)
    }
    const result = await this.request<{ revision: string; changed: boolean }>(`sessions/${encodeURIComponent(id)}/snapshot`, {
      method: "POST", body,
    })
    this.revisions.set(id, result.revision)
    this.operation = "checkpoint_write"
    await ctx.storage.set(key, { revision: result.revision, hashes, projectionVersion: 2, infoHash, snapshotHash, ...capturedIdentity, ...(stamp && { stamp }) })
    log("captured", { session_id: id, revision: result.revision, messages: transcript.messages.length, uploaded_messages: upserts.length })
  }

  private async wait(milliseconds?: number): Promise<void> {
    if (this.signal.aborted) return
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        this.signal.removeEventListener("abort", finish)
        this.wake = undefined
        resolve()
      }
      const timer = milliseconds === undefined ? undefined : setTimeout(finish, Math.max(1, milliseconds))
      this.wake = finish
      this.signal.addEventListener("abort", finish, { once: true })
    })
  }

  async run(): Promise<void> {
    while (!this.signal.aborted) {
      let current: string | undefined
      try {
        if (!this.sourceRegistered && this.config.sourceAlias !== undefined) {
          this.operation = "source_register"
          await this.request("source", { method: "PUT", body: JSON.stringify({ alias: this.config.sourceAlias }) })
          this.sourceRegistered = true
        }
        if (this.reconcileRequested || this.repairRequested) {
          const full = this.repairRequested
          this.reconcileRequested = this.repairRequested = false
          try {
            await this.inventory()
            await this.scan(full)
          } catch (error) {
            this.reconcileRequested = true
            this.repairRequested ||= full
            throw error
          }
        } else if (Date.now() >= this.nextScan) await this.scan(false)
        const now = Date.now()
        let wait = this.nextScan - now
        pending: for (const queue of [this.dirty, this.backfill]) {
          for (const id of queue) {
            const settle = (this.activity.get(id) ?? 0) + 250 - now
            if (settle <= 0) { current = id; break pending }
            wait = Math.min(wait, settle)
          }
        }
        if (!current) {
          if (!this.reconcileRequested && !this.repairRequested) await this.wait(Number.isFinite(wait) ? wait : undefined)
          continue
        }
        this.dirty.delete(current)
        this.backfill.delete(current)
        this.activity.delete(current)
        await this.capture(current)
        this.failures = 0
      } catch (error) {
        if (this.signal.aborted) break
        if (error instanceof SyncError && error.code === "revision_conflict" && current) {
          this.revisions.set(current, error.revision ?? null)
          this.dirty.add(current)
        } else if (error instanceof SyncError && error.code === "purged" && current) {
          this.purged.add(current)
          continue
        } else {
          log("sync_failed", { session_id: current, operation: this.operation, code: errorCode(error), format: this.source.format })
          if (error instanceof SyncError && !error.retryable) {
            if (!current || error instanceof SourceError) {
              log("disabled_until_reload")
              break
            }
            continue
          }
          if (current) this.backfill.add(current)
          this.source.reset?.()
          this.reconcileRequested = true
        }
        const backoff = Math.min(30_000, 500 * 2 ** Math.min(this.failures++, 6))
        await delay(backoff, undefined, { signal: this.signal }).catch(() => {})
      }
    }
  }
}
