import { setTimeout as delay } from "node:timers/promises"
import { isSessionNotFoundError, OpenCode, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { Plugin } from "@opencode/plugin"
import { Antigravity } from "./antigravity"
import type { Config } from "./config"
import { deliver } from "./delivery"
import { SourceError, SyncError, errorCode, log } from "./log"
import { digest, Sync } from "./sync"

export class Collector {
  private readonly members = new Map<Plugin.Context, { events: AbortController; task: Promise<void> }>()
  private readonly lifetime = new AbortController()
  private readonly context = () => this.members.keys().next().value!
  private readonly opencode: Sync
  private readonly antigravity?: Sync
  private client?: Promise<OpenCodeClient>
  private running?: Promise<void>

  constructor(private readonly config: Config, version: string) {
    this.opencode = new Sync(config, {
      format: "opencode.v2",
      version,
      list: () => this.list(),
      read: async (sessionID) => {
        const client = await this.connect()
        try { return await client.experimental.session.export({ sessionID }, { signal: this.signal() }) }
        catch (error) { if (!isSessionNotFoundError(error)) throw error }
      },
      reset: () => { this.client = undefined },
    }, this.lifetime.signal, this.context)
    if (config.antigravity) {
      this.antigravity = new Sync(config.antigravity, new Antigravity(), this.lifetime.signal, this.context)
    }
  }

  matches(other: Config): boolean {
    return JSON.stringify(this.config) === JSON.stringify(other)
  }

  get closed(): boolean { return this.lifetime.signal.aborted }

  attach(ctx: Plugin.Context): () => Promise<boolean> {
    const events = new AbortController()
    this.members.set(ctx, { events, task: this.subscribe(ctx, events.signal) })
    this.opencode.refresh()
    this.running ??= Promise.all([
      this.opencode.run(),
      this.antigravity?.run(),
      deliver(this.config, () => this.connect(), this.lifetime.signal, (id) => this.opencode.mark(id, false)),
    ]).then(() => {})
    return async () => {
      events.abort()
      const member = this.members.get(ctx)!
      this.members.delete(ctx)
      if (this.members.size) { await member.task; return false }
      this.lifetime.abort()
      await Promise.all([this.running, member.task])
      return true
    }
  }

  repair(): void {
    this.opencode.repair()
    this.antigravity?.repair()
  }

  private async *list() {
    const client = await this.connect()
    let cursor: string | undefined
    do {
      const page = await client.session.list({ limit: 200, ...(cursor ? { cursor } : {}) }, { signal: this.signal() })
      for (const session of page.data) yield { id: session.id, stamp: digest(session) }
      cursor = page.cursor.next ?? undefined
    } while (cursor && !this.closed)
  }

  private async subscribe(ctx: Plugin.Context, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const event of ctx.event.subscribe({ signal })) {
          if (!event.type.startsWith("session.") || !("durable" in event) || !event.durable) continue
          this.opencode.mark(event.durable.aggregateID, event.type === "session.deleted")
        }
      } catch (error) {
        if (!signal.aborted) log("event_stream_interrupted", { code: errorCode(error) })
      }
      if (!signal.aborted) {
        await delay(1_000, undefined, { signal }).catch(() => {})
        if (signal.aborted) break
        this.opencode.refresh()
      }
    }
  }

  private signal(): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(30_000)])
  }

  /** Capture and delivery share one connection, opened once even when both ask at the same time. */
  private connect(): Promise<OpenCodeClient> {
    return this.client ??= this.open().catch((error) => {
      this.client = undefined
      throw error
    })
  }

  private async open(): Promise<OpenCodeClient> {
    const endpoint = this.config.opencodeUrl
      ? { url: this.config.opencodeUrl, auth: { type: "basic" as const, username: "opencode", password: this.config.opencodePassword! } }
      : await Service.discover({ file: this.config.serviceFile })
    if (!endpoint) throw new SyncError("opencode_not_ready")
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const info = await client.server.info({ signal: this.signal() })
    if (info.pid !== process.pid) throw new SourceError("opencode_host_mismatch")
    log("connected", { source_id: this.config.sourceID })
    return client
  }
}
