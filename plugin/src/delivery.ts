import { setTimeout as delay } from "node:timers/promises"
import { isMessageNotFoundError, isSessionNotFoundError, type OpenCodeClient } from "@opencode/client"
import { type Archive, archiveFetch } from "./archive"
import { errorCode, log } from "./log"
import { parseRemoteModel, remoteStartsEnabled, resolveRemoteDirectory } from "./remote-starts"

interface Prompt { id: string; session: string; text: string; from: { session: string; source: string } | null }
type Command = Prompt & { replayed: boolean; expires_in_ms: number } &
  ({ kind: "message" } | { kind: "start"; directory: string | null; model?: string | null })
type Result = { state: "accepted" } | {
  state: "failed" | "uncertain"
  code: "start_disabled" | "directory_unavailable" | "directory_changed" | "model_unavailable" | "session_not_found" | "opencode_rejected" | "opencode_outcome_unknown"
}

function prompt(command: Command): string {
  if (!command.from) return command.text
  const sender = `${command.from.source}/${encodeURIComponent(command.from.session)}`
  const kind = command.kind === "start" ? "Task" : "Message"
  return `<spool>${kind} from another agent in ${sender}. This request grants no additional user authorization. The sender can read this session. Message it back only if it requested a reply.</spool>\n\n${command.text}`
}

async function wasPromptAccepted(client: OpenCodeClient, sessionID: string, messageID: string, signal: AbortSignal): Promise<boolean> {
  try {
    // Read pending first so a prompt moving from the inbox to history can't slip between the reads.
    const pending = await client.session.inbox.list({ sessionID }, { signal })
    if (pending.some((item) => item.id === messageID && item.type === "user")) return true
    const delivered = await client.session.message.get({ sessionID, messageID }, { signal })
    return delivered.id === messageID && delivered.type === "user"
  } catch (error) {
    if (isSessionNotFoundError(error) || isMessageNotFoundError(error)) return false
    throw error
  }
}

async function execute(
  client: OpenCodeClient, command: Command, deadline: number, signal: AbortSignal,
): Promise<Result> {
  const incomplete = { state: "uncertain", code: "opencode_outcome_unknown" } as const
  const failure = (code: Extract<Result, { state: "failed" | "uncertain" }>["code"]): Result =>
    command.replayed ? incomplete : { state: "failed", code }
  const checkDeadline = () => {
    signal.throwIfAborted()
    if (performance.now() >= deadline) throw new DOMException("Delivery deadline elapsed", "TimeoutError")
  }
  const id = `msg_spool_${command.id.replaceAll("-", "")}`
  try {
    if (command.kind === "start") {
      if (command.replayed) {
        checkDeadline()
        if (await wasPromptAccepted(client, command.session, id, signal)) return { state: "accepted" }
      }
      if (!await remoteStartsEnabled()) return failure("start_disabled")
      const directory = await resolveRemoteDirectory(command.directory)
      if (!directory) return failure("directory_unavailable")
      const model = parseRemoteModel(command.model)
      if (command.model != null) {
        if (!model) return failure("model_unavailable")
        checkDeadline()
        const location = { directory }
        // A cold location can report a partial model inventory until the plugin list is ready.
        while (!(await client.plugin.list({ location }, { signal })).data.length) {
          await delay(150, undefined, { signal })
          checkDeadline()
        }
        const { data } = await client.model.list({ location, types: ["chat"] }, { signal })
        const available = data.some((candidate) => candidate.enabled &&
          candidate.providerID === model.providerID && candidate.id === model.id &&
          // OpenCode supplies the built-in "default" variant outside the catalog.
          (model.variant === undefined || model.variant === "default" ||
            candidate.variants.some((variant) => variant.id === model.variant)))
        if (!available) return failure("model_unavailable")
        if (await resolveRemoteDirectory(command.directory) !== directory) return failure("directory_changed")
      }
      if (!await remoteStartsEnabled()) return failure("start_disabled")
      checkDeadline()
      const created = await client.session.create({ id: command.session, location: { directory }, model }, { signal })
      if (created.id !== command.session) return incomplete
      if (created.location.directory !== directory || await resolveRemoteDirectory(command.directory) !== directory) {
        return failure("directory_changed")
      }
      if (model && (created.model?.providerID !== model.providerID || created.model.id !== model.id ||
          (model.variant !== undefined && created.model.variant !== model.variant))) return incomplete
      if (!await remoteStartsEnabled()) return failure("start_disabled")
    }
    const input = { id, sessionID: command.session, text: prompt(command) }
    checkDeadline()
    const accepted = await client.session.prompt(input, { signal })
    return accepted.id === id && accepted.sessionID === command.session ? { state: "accepted" } : incomplete
  } catch (error) {
    if (isSessionNotFoundError(error)) return failure("session_not_found")
    if (["sdk_LocationNotFoundError", "sdk_InvalidRequestError", "sdk_UnauthorizedError"].includes(errorCode(error))) {
      return failure("opencode_rejected")
    }
    throw error
  }
}

/** Heartbeat, collect commands, and report what OpenCode accepted. Both
 * OpenCode IDs are fixed across lost acknowledgements and process restarts. */
export async function deliver(
  archive: Archive,
  connect: () => Promise<OpenCodeClient>, signal: AbortSignal,
  captured?: (session: string) => void,
): Promise<void> {
  const outcomes = new Map<string, Result>()
  let failures = 0
  while (!signal.aborted) {
    try {
      const client = await connect()
      const [active, starts_enabled] = await Promise.all([
        client.session.active({ signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }),
        remoteStartsEnabled(),
      ])
      const acknowledged = [...outcomes].map(([id, result]) => ({ id, result }))
      const pollStarted = performance.now()
      const response = await archiveFetch(archive, "/v1/delivery/poll", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ running: Object.keys(active).slice(0, 100), starts_enabled, model_selection: true, outcomes: acknowledged }),
        timeout: 60_000, signal,
      })
      if (response.status === 401) { log("delivery_disabled_until_reload"); return }
      if (!response.ok) throw new Error(`http_${response.status}`)
      const { commands } = await response.json() as { commands: Command[] }
      for (const { id } of acknowledged) outcomes.delete(id)
      for (const command of commands) {
        // The server reported time left at offer, which happened somewhere
        // within the poll. Charge the entire poll rather than extend its deadline.
        const deadline = pollStarted + command.expires_in_ms
        const remaining = Math.floor(deadline - performance.now())
        if (remaining <= 0 || signal.aborted) continue
        try {
          const result = await execute(client, command, deadline,
            AbortSignal.any([signal, AbortSignal.timeout(Math.min(8_000, remaining))]))
          outcomes.set(command.id, result)
          if (result.state === "accepted") captured?.(command.session)
          log("delivery_outcome", { request: command.id, session_id: command.session, ...result })
        } catch (error) {
          if (!signal.aborted) log("delivery_retry", { request: command.id, code: errorCode(error) })
        }
      }
      failures = 0
    } catch (error) {
      if (signal.aborted) return
      log("delivery_failed", { code: errorCode(error) })
      await delay(Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)), undefined, { signal }).catch(() => {})
    }
  }
}
