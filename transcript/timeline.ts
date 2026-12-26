import { bounded, fileMarker, record, toolMarker, toolPreview, visible } from "./outline"


export type TimelineItem =
  | { kind: "speech"; text: string; role: "user" | "assistant"; part?: number }
  | { kind: "tool"; label: string; part: number; failed?: true; preview?: string }
  | { kind: "file"; label: string; part: number; mime?: string }
  | { kind: "reasoning" | "error"; label: string; part?: number }
  | { kind: "activity"; label: string; part?: number; preview?: string }
  | { kind: "more_activity"; label: string }
  | { kind: "compaction"; text: string; status: string; reason?: string }
  | { kind: "delegation_call"; text: string; part: number; call_id: string; call_status?: string; reported_child_status?: string; child?: string }
  | { kind: "delegation_report"; text: string; child: string; state: string }

function nativeId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 &&
    value.isWellFormed() && !value.includes("\0") && Buffer.byteLength(value) <= 512 ? value : undefined
}

function label(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? bounded(value, 256) : undefined
}

function file(part: unknown, position: number): TimelineItem {
  const { name, mime } = fileMarker(part)
  return { kind: "file", label: name ?? "Attachment", part: position, mime }
}

function assistantPart(value: unknown, part: number, native: boolean): TimelineItem | undefined {
  const input = record(value)
  if (input.type === "text" && typeof input.text === "string") {
    return input.text.trim() ? { kind: "speech", text: visible(input.text), role: "assistant", part } : undefined
  }
  if (input.type === "reasoning") return { kind: "reasoning", label: "Reasoning", part }
  if (input.type === "file") return file(input, part)
  if (input.type === "tool") {
    const state = record(input.state)
    const call_id = nativeId(input.id)
    if (native && call_id && (input.name === "subagent" || input.name === "task")) {
      const legacy = input.name === "task"
      const meta = record(state.metadata)
      const child = nativeId(legacy ? meta.sessionId : meta.sessionID)
      if (!legacy || (child && nativeId(meta.parentSessionId))) {
        const description = label(record(state.input).description)
        const observed = state.status === "error" ? "call failed"
          : state.status === "completed" && child && (meta.status === "running" || meta.background === true) ? "launch recorded"
          : state.status === "completed" && child && meta.status === "completed" ? "child completion reported by call"
          : "call recorded"
        return {
          kind: "delegation_call", text: `Delegation ${observed}${description ? ` · ${description}` : ""}`,
          part, call_id, call_status: label(state.status), reported_child_status: legacy ? undefined : label(meta.status), child,
        }
      }
    }
    const { name, preview, failed } = toolMarker(input)
    return { kind: "tool", label: name, part, preview, failed }
  }
  return { kind: "activity", label: "Assistant activity", part }
}

/** One source entry in, ordered, attributable items out. No live host lookups. */
export function projectTimeline(format: string, value: unknown): TimelineItem[] {
  const message = record(value)
  const native = format === "opencode.v2"
  const items: TimelineItem[] = []
  const maxActivity = 256
  let activityCount = 0
  const appendPart = (item: TimelineItem | undefined) => {
    if (!item) return
    if ("text" in item || activityCount < maxActivity) {
      items.push(item)
    } else if (activityCount === maxActivity) {
      items.push({ kind: "more_activity", label: "More activity" })
    }
    if (!("text" in item)) activityCount++
  }
  switch (message.type) {
    case "user": {
      if (typeof message.text === "string" && message.text.trim()) {
        items.push({ kind: "speech", text: visible(message.text), role: "user" })
      }
      if (Array.isArray(message.files)) {
        message.files.slice(0, maxActivity + 1).forEach((value, index) => appendPart(file(value, index)))
      }
      if (typeof message.text !== "string") items.push({ kind: "activity", label: "Message details" })
      return items
    }
    case "assistant": {
      if (Array.isArray(message.content)) {
        for (const [index, part] of message.content.entries()) appendPart(assistantPart(part, index, native))
      } else {
        items.push({ kind: "activity", label: "Message details" })
      }
      if (message.error != null) items.push({ kind: "error", label: "Assistant error" })
      return items
    }
    case "compaction": {
      const status = message.status
      if (native && (status === "completed" || status === "failed" || status === "running")) {
        const reason = message.reason === "auto" || message.reason === "manual" ? message.reason : undefined
        return [{ kind: "compaction", status, reason, text: `Compaction ${status}${reason ? ` · ${reason}` : ""}` }]
      }
      break
    }
    case "synthetic": {
      const meta = record(message.metadata)
      const child = nativeId(meta.childID)
      if (native && meta.source === "subagent" && child &&
          (meta.state === "completed" || meta.state === "error" || meta.state === "cancelled")) {
        const agent = label(meta.agent)
        return [{ kind: "delegation_report", child, state: meta.state, text: `Delegation reported ${meta.state}${agent ? ` · ${agent}` : ""}` }]
      }
      break
    }
  }
  const description = label(message.description)
  const activity = message.type === "shell" ? "Shell activity"
    : message.type === "synthetic" || message.type === "system" ? description ?? "Context"
    : message.type === "idle" ? "Session idle"
    : message.type === "agent-switched" ? "Agent changed"
    : message.type === "model-switched" ? "Model changed"
    : message.type === "location-switched" ? "Location changed"
    : message.type === "skill" ? "Skill activated" : "Session event"
  return [{ kind: "activity", label: activity, preview: message.type === "shell" ? toolPreview(message.command) : undefined }]
}
