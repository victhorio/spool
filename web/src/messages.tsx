import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import DOMPurify from "dompurify"
import { Marked } from "marked"
import { conversation, fileMarker, type Conversation, type Marker, type Outline } from "../../transcript/outline"
import { ArchiveError, messageDetailPath, object, read, sessionHref, type ConversationMessage, type Document, type Transcript } from "./api"
import { plainClick } from "./shell"
import { Icon } from "./icons"
import { ActivitySummary } from "./activity"

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
const markdown = new Marked({
  gfm: true,
  renderer: {
    html: ({ text }) => escape(text),
    image: ({ text }) => `<span class="attachment">Image · ${escape(text || "attachment")}</span>`,
  },
})

// Links to image artifacts, on this reader or as written by agents with its full URL.
const artifactImage = /^(?:https?:\/\/[^/]+)?\/artifacts\/(art_[a-z0-9]{12})(?:\/content)?$/
const artifactMarkdown = new Marked({
  gfm: true,
  renderer: {
    html: ({ text }) => escape(text),
    image: ({ href, text }) => {
      const match = artifactImage.exec(href)
      return `<img src="${escape(match ? `/artifacts/${match[1]}/content` : href)}" alt="${escape(text)}">`
    },
  },
})

/** Sanitized Markdown. Only artifact Markdown shows images. */
export function Markdown({ text, artifact = false }: { text: string; artifact?: boolean }) {
  const parser = artifact ? artifactMarkdown : markdown
  const html = DOMPurify.sanitize(parser.parse(text, { async: false }), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [
      ...(artifact ? [] : ["img"]),
      "style",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "video",
      "audio",
      "iframe",
      "object",
      "embed",
    ],
    FORBID_ATTR: ["style"],
  })
  return <div className="prose" dangerouslySetInnerHTML={{ __html: html }} />
}

export function Disclosure({
  label,
  meta,
  children,
  className = "",
  keepMounted = false,
}: {
  label: ReactNode
  meta?: ReactNode
  children: ReactNode
  className?: string
  /** Keeps fragment targets in the DOM while the disclosure is closed. */
  keepMounted?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <details
      className={`disclosure ${className}`}
      onToggle={keepMounted ? undefined : (event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="disclosure-label">{label}</span>
        {meta && <span className="disclosure-meta">{meta}</span>}
      </summary>
      {(open || keepMounted) && <div className="disclosure-body">{children}</div>}
    </details>
  )
}

function Code({ value }: { value: unknown }) {
  return (
    <pre>
      <code>{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</code>
    </pre>
  )
}

const imageType = /^image\/(png|jpeg|webp|gif|avif)$/

function embeddedImage(file: unknown) {
  if (!object(file) || typeof file.mime !== "string" || !imageType.test(file.mime)) return
  const prefix = `data:${file.mime};base64,`
  if (typeof file.uri === "string" && file.uri.startsWith(prefix)) return file.uri
  if (typeof file.data !== "string" || !file.data) return
  if (file.data.startsWith(prefix)) return file.data
  if (/^[a-zA-Z0-9+/]+={0,2}$/.test(file.data)) return prefix + file.data
}

function AttachmentDialog({ name, src, onError, children }: {
  name: string; src?: string; onError?: () => void; children?: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  return <>
    <button className={src ? "image-preview" : "file-preview"} data-tip={name}
      aria-label={`${src ? "Enlarge" : "Inspect"} ${name}`} aria-haspopup="dialog"
      onClick={() => { setOpen(true); dialog.current?.showModal() }}>
      {src ? <img src={src} alt={name} onError={onError} /> :
        <><Icon name="text" /><span>{name}</span></>}
    </button>
    <dialog ref={dialog} className="image-viewer" aria-label={name}
      onClose={() => setOpen(false)}
      onClick={event => { if (event.target === event.currentTarget) dialog.current?.close() }}>
      <div>
        <span>{name}</span>
        <button className="icon-button" aria-label="Close attachment" onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </div>
      {open && (src ? <img src={src} alt={name} /> : children)}
    </dialog>
  </>
}

function FileContent({ file }: { file: unknown }) {
  const [failed, setFailed] = useState(false)
  const src = useMemo(() => embeddedImage(file), [file])
  return <AttachmentDialog name={fileMarker(file).name || "Attachment"} src={failed ? undefined : src}
    onError={() => setFailed(true)}><Code value={file} /></AttachmentDialog>
}

function ExecutionOutcome({ exit, truncated }: { exit: unknown; truncated?: unknown }) {
  return (
    <>
      {(typeof exit === "number" || typeof exit === "string") && (
        <p className="detail-note">Exit code: {exit}</p>
      )}
      {truncated === true && <p className="detail-note">Output was truncated.</p>}
    </>
  )
}

function ToolDetails({ tool }: { tool: unknown }) {
  const state = object(tool) && tool.state
  if (!object(state) || !(typeof state.input === "string" || object(state.input)))
    return <Code value={tool} />
  return (
    <>
      <h4>Input</h4>
      <Code value={state.input} />
      <ExecutionOutcome exit={state.exitCode} truncated={state.truncated} />
      {"error" in state && (
        <>
          <h4>Error</h4>
          <Code value={state.error} />
        </>
      )}
      {Array.isArray(state.content) && (
        <>
          <h4>Result</h4>
          {state.content.map((content: unknown, index) =>
            object(content) && content.type === "text" && typeof content.text === "string" ? (
              <Code key={index} value={content.text} />
            ) : object(content) && content.type === "file" ? (
              <FileContent key={index} file={content} />
            ) : (
              <Code key={index} value={content} />
            ),
          )}
        </>
      )}
      {state.content !== undefined && !Array.isArray(state.content) && (
        <Code value={state.content} />
      )}
      {!("content" in state) && state.status !== "error" && (
        <p className="muted">
          Status: {typeof state.status === "string" ? state.status : "Unknown"}
        </p>
      )}
    </>
  )
}

function contextDetails(role: string, message: Document, outline: Outline | null): ReactNode {
  switch (role) {
    case "compaction":
      return typeof message.summary === "string"
        ? <Markdown text={message.summary} />
        : <Code value={message.error ?? message} />
    case "synthetic":
    case "system":
      return typeof message.text === "string" ? <Markdown text={message.text} /> : <Code value={message} />
    case "shell": {
      const output = message.output
      return typeof message.command === "string" ? (
        <>
          <Code value={message.command} />
          {!outline?.status && typeof message.status === "string" && (
            <p className="detail-note">Status: {message.status}</p>
          )}
          <ExecutionOutcome exit={message.exit} truncated={object(output) && output.truncated} />
          {output !== undefined && (
            <Code value={object(output) && typeof output.output === "string" ? output.output : output} />
          )}
        </>
      ) : <Code value={message} />
    }
    default:
      return <Code value={message} />
  }
}

function contextLabel(role: string, outline?: Outline | null): ReactNode {
  switch (role) {
    case "compaction":
      if (outline?.status === "failed") return "Compaction failed"
      if (outline?.status === "completed") return "Context compacted"
      return "Compaction"
    case "system":
      return outline?.description ?? (outline ? "System instructions" : "System message")
    case "synthetic":
      return outline?.description ?? "Context"
    case "shell":
      return <ToolLabel name="Shell" preview={outline?.preview} />
    case "agent-switched":
      return outline?.agent ? `Agent · ${outline.agent}` : "Agent changed"
    case "model-switched":
      return outline?.model ? `Model · ${outline.model}` : "Model changed"
    case "location-switched":
      return "Location changed"
    case "skill":
      return "Skill activated"
    case "idle":
      return "Session idle"
    default:
      return "Session event"
  }
}

type OriginalMessage = Conversation & { raw: Document }

function originalMessage(raw: Document): OriginalMessage {
  return { ...conversation(raw), raw }
}

const Details = createContext<{
  path: (index: number) => string
  load: (index: number) => Promise<OriginalMessage>
  reload: () => void
  source: string
  citation: (entry: string) => string
  followCitation: (entry: string) => void
} | null>(null)

function OriginalMessageLink({ index, label = "Open original message", icon = false }: {
  index: number; label?: string; icon?: boolean
}) {
  const { path } = useContext(Details)!
  if (icon) return <a className="icon-button message-original" href={path(index)} target="_blank" rel="noopener"
    aria-label={`${label} ${index}`} data-tip={label}>{"{}"}</a>
  return <a href={path(index)} target="_blank" rel="noopener">{label}</a>
}

function CopyMessage({ message }: { message: MessageView }) {
  const [feedback, setFeedback] = useState("")
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(""), 1800)
    return () => clearTimeout(timer)
  }, [feedback])
  async function copy() {
    const text = message.parts.flatMap(part => part.kind === "text" && part.text.trim() ? [part.text] : [])
    try {
      await navigator.clipboard.writeText(text.join("\n\n"))
      setFeedback("Copied")
    } catch {
      setFeedback("Couldn’t copy")
    }
  }
  return <button className="message-copy icon-button" aria-label={`Copy text of message ${message.index}`}
    data-tip="Copy message text" onClick={copy}>
    <Icon name={feedback === "Copied" ? "check" : "copy"} size={15} />
    {feedback && <span role="status">{feedback}</span>}
  </button>
}

/** The archive validates counts, but only the original establishes which part a label describes. */
function matchesOutline(outline: Outline, original: Outline | null): boolean {
  if (!original) return false
  const { parts, ...labels } = outline
  const { parts: originalParts, ...originalLabels } = original
  const expected = parts ?? []
  const actual = originalParts ?? []
  const sameLabels = (left: object, right: Document) => {
    const entries = Object.entries(left).filter(([, value]) => value != null)
    return entries.length === Object.values(right).filter(value => value != null).length &&
      entries.every(([key, value]) => right[key] === value)
  }
  return sameLabels(labels, originalLabels) && expected.length === actual.length &&
    expected.every((part, index) => sameLabels(part, actual[index]))
}

function Evidence({
  message,
  render,
}: {
  message: MessageView
  render: (message: OriginalMessage) => ReactNode
}) {
  const { load, reload } = useContext(Details)!
  const { index, original, role, outline } = message
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ original: OriginalMessage } | { error: unknown }>()
  useEffect(() => {
    if (original) return
    let mounted = true
    void load(index).then(
      (original) => { if (mounted) setResult({ original }) },
      (error: unknown) => { if (mounted) setResult({ error }) },
    )
    return () => { mounted = false }
  }, [load, index, original, attempt])

  if (original) return render(original)
  if (!result) return <p className="detail-note" role="status">Loading details…</p>
  if ("original" in result) {
    if (role === result.original.role && (!outline || matchesOutline(outline, result.original.outline)))
      return render(result.original)
    return (
      <>
        <p className="detail-note">These details don’t match the conversation.</p>
        <OriginalMessageLink index={index} />
      </>
    )
  }
  const status = result.error instanceof ArchiveError && result.error.status
  const reloadRequired = status === 409 || status === 404
  return (
    <div className="detail-error">
      <p className="detail-note" role="alert">
        {status === 409
          ? "This session changed. Reload it to see the latest details."
          : status === 404
            ? "This message is no longer available."
            : "Couldn’t load these details."}
      </p>
      <button className="text-button" onClick={reloadRequired ? reload : () => {
        setResult(undefined)
        setAttempt((attempt) => attempt + 1)
      }}>
        {reloadRequired ? "Reload session" : "Try again"}
      </button>
    </div>
  )
}

type Detail = Exclude<Marker, { kind: "text" }>
type Part = { position: number } & (
  Detail | { kind: "text"; text: string } | { kind: "details" } |
  { kind: "activity"; label: string; preview?: string } | { kind: "more_activity" } |
  { kind: "event"; label: string; child?: string }
)

type MessageView = {
  id: string
  index: number
  role: string
  outline: Outline | null
  agent?: string
  parts: Part[]
  original?: OriginalMessage
}

/** Bind prose to its place in the original message once, before grouping turns.
 * Without an outline we know the Markdown boundaries but not where tools ran. */
function messageView(
  { id, index }: Pick<ConversationMessage, "id" | "index">,
  content: Conversation | OriginalMessage,
): MessageView {
  const { role, prose, outline } = content
  const parts: Part[] = []
  if (role === "user" || !outline?.parts) {
    for (const [position, text] of prose.entries()) parts.push({ kind: "text", position, text })
  }
  if (outline?.parts) {
    let span = 0
    for (const [position, marker] of outline.parts.entries()) {
      if (marker.kind === "text") parts.push({ kind: "text", position, text: prose[span++]! })
      else parts.push({ ...marker, position })
    }
  } else if (role === "assistant" || role === "user") {
    parts.push({ kind: "details", position: prose.length })
  }
  return { id, index, role, outline, parts, original: "raw" in content ? content : undefined }
}

function timelineView(message: Extract<ConversationMessage, { timeline: unknown }>): MessageView {
  const parts = message.timeline.map<Part>((item, ordinal) => {
    const position = ("part" in item ? item.part : undefined) ?? -ordinal - 1
    switch (item.kind) {
      case "speech": return { kind: "text", position, text: item.text }
      case "tool": return { kind: "tool", position, name: item.label, failed: item.failed, preview: item.preview }
      case "file": return { kind: "file", position, name: item.label, mime: item.mime }
      case "reasoning": return { kind: "reasoning", position }
      case "error": return { kind: "error", position }
      case "activity": return { kind: "activity", position, label: item.label, preview: item.preview }
      case "more_activity": return { kind: "more_activity", position }
      case "compaction": return { kind: "event", position, label: item.status === "completed" ? "Compacted" : item.text }
      case "delegation_call":
      case "delegation_report": return { kind: "event", position, label: item.text, child: item.child }
    }
  })
  return { id: message.id, index: message.index, role: message.role, outline: null, agent: message.agent, parts }
}

function MessageFrame({
  linked,
  message,
  part,
  className = "",
  children,
}: {
  linked: boolean
  message: MessageView
  part?: number
  className?: string
  children: ReactNode
}) {
  const { index, id } = message
  const { citation, followCitation } = useContext(Details)!
  return (
    <article
      id={String(index)}
      className={`message-frame ${className}${linked ? " linked" : ""}`}
      data-message-id={id}
      data-part-message={part === undefined ? undefined : index}
      data-part-index={part}
      aria-label={message.role === "user" ? "User" : undefined}
    >
      <a className="message-link" href={citation(id)} aria-label={`Link to message ${index}`} onClick={event => {
        if (!plainClick(event)) return
        event.preventDefault()
        followCitation(id)
      }}>
        #{index}
      </a>
      <div className="message-actions">
        {message.parts.some(part => part.kind === "text" && part.text.trim()) && <CopyMessage message={message} />}
        <OriginalMessageLink index={index} icon />
      </div>
      {children}
    </article>
  )
}

function ToolLabel({ name, preview }: { name: string; preview?: string }) {
  return <>
    <span className="tool-name">{name}</span>
    {preview && <span className="tool-preview">{preview}</span>}
  </>
}

type FilePart = Extract<Part, { kind: "file" }>

// Attachment bytes live in the pinned original. Only fetch originals near the viewport.
function Attachment({ message, part }: { message: MessageView; part: FilePart }) {
  const frame = useRef<HTMLDivElement>(null)
  const [load, setLoad] = useState(!!message.original)
  const image = imageType.test(part.mime ?? "")
  useEffect(() => {
    if (load || !image) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setLoad(true)
    }, { rootMargin: "240px" })
    observer.observe(frame.current!)
    return () => observer.disconnect()
  }, [load, image])
  const content = <Evidence message={message} render={({ raw }) => {
    const items = message.role === "user" ? raw.files : raw.content
    const file = Array.isArray(items) && items[part.position]
    if (!file) return <OriginalMessageLink index={message.index} />
    return image ? <FileContent file={file} /> : <Code value={file} />
  }} />
  if (!image) return <div className="attachment-slot">
    <AttachmentDialog name={part.name || "File attachment"}>{content}</AttachmentDialog>
  </div>
  return <div ref={frame} className="attachment-slot image-slot">
    {load ? content : <Icon name="image" />}
  </div>
}

type DetailPart = Exclude<Detail, { kind: "file" }>

function partLabel(part: DetailPart): ReactNode {
  switch (part.kind) {
    case "tool": return <ToolLabel name={part.name} preview={part.preview} />
    case "reasoning": return "Thinking"
    case "error": return "Assistant error"
    case "other": return "Message content"
  }
}

function PartDetail({ part, children }: { part: DetailPart; children: ReactNode }) {
  const failed = part.kind === "error" || (part.kind === "tool" && part.failed)
  const classes = [part.kind === "tool" && "tool", failed && "failed"].filter(Boolean).join(" ")
  const meta = part.kind === "tool" && failed ? "Failed" : undefined
  return (
    <Disclosure label={partLabel(part)} meta={meta} className={classes}>
      {children}
    </Disclosure>
  )
}

function MessagePart({ message, part }: { message: MessageView; part: Part }) {
  const { source } = useContext(Details)!
  if (part.kind === "file") return <Attachment message={message} part={part} />
  if (part.kind === "text") return message.role === "user"
    ? <div className="user-text">{part.text}</div>
    : <Markdown text={part.text} />
  if (part.kind === "more_activity") return <OriginalMessageLink index={message.index} label="More activity in original message" />
  if (part.kind === "activity" || part.kind === "event") {
    const delegation = part.kind === "event" && message.role !== "compaction"
    const label = part.kind === "activity" && part.preview ? <ToolLabel name={part.label} preview={part.preview} /> : part.label
    return (
      <Disclosure label={label} className={delegation ? "delegation" : message.role === "compaction" ? "compaction" : ""}>
        {part.kind === "event" && part.child && (
          <p><a href={sessionHref(`${source}/${part.child}`)}>Referenced session</a></p>
        )}
        <Evidence message={message} render={({ raw }) => {
          const selected = Array.isArray(raw.content) && raw.content[part.position]
          return selected ? <Code value={selected} /> : contextDetails(message.role, raw, message.outline)
        }} />
      </Disclosure>
    )
  }
  if (part.kind === "details") return (
    <Disclosure label="Message details">
      <Evidence message={message} render={(evidence) => {
        const original = messageView(message, evidence)
        const details = original.parts.filter(item => item.kind !== "text" && item.kind !== "details")
        if (!details.length) return <Code value={evidence.raw} />
        return <>
          {details.map(item => <MessagePart key={item.position} message={original} part={item} />)}
        </>
      }} />
    </Disclosure>
  )
  return (
    <PartDetail part={part}>
      <Evidence message={message} render={({ raw }) => {
        const items = raw.content
        const value = part.kind === "error" ? raw.error : Array.isArray(items) ? items[part.position] : undefined
        if (value === undefined) return <Code value={raw} />
        if (part.kind === "tool") return <ToolDetails tool={value} />
        if (part.kind === "reasoning" && object(value) && typeof value.text === "string")
          return <Markdown text={value.text} />
        return <Code value={value} />
      }} />
    </PartDetail>
  )
}

function CitedPassage({ text }: { text: string }) {
  return <blockquote className="cited-passage" aria-label="Cited passage" data-cited-passage>{text}</blockquote>
}

const Message = memo(function Message({ message, linked, excerpt }: { message: MessageView; linked: boolean; excerpt?: string }) {
  const { role, outline } = message
  if (role === "user") {
    const files = message.parts.filter(part => part.kind === "file")
    const body = message.parts.filter(part => part.kind !== "file")
    return (
      <MessageFrame message={message} linked={linked} className="message user-message">
        {excerpt !== undefined && <CitedPassage text={excerpt} />}
        {files.length > 0 && <div className="prompt-attachments">
          {files.map(part => <Attachment key={part.position} message={message} part={part} />)}
        </div>}
        {body.length > 0 && <div className="user-prompt">
          {body.map(part =>
            <MessagePart key={`${part.kind}:${part.position}`} message={message} part={part} />,
          )}
        </div>}
      </MessageFrame>
    )
  }

  const context = ["compaction", "synthetic", "system", "shell"].includes(role)
  const meta = role === "compaction" ? outline?.reason : role === "shell" ? outline?.status : undefined
  return (
    <MessageFrame message={message} linked={linked}
      className={context ? "message context-message" : "session-event"}>
      {excerpt !== undefined && <CitedPassage text={excerpt} />}
      {message.parts.some((part) => part.kind === "activity" || part.kind === "event") ?
        message.parts.map((part) => <MessagePart key={`${part.kind}:${part.position}`} message={message} part={part} />) :
        <Disclosure label={contextLabel(role, outline)} meta={meta} className={outline?.status === "failed" ? "failed" : ""}>
        <Evidence message={message} render={(original) => {
          const labels = !outline && original.outline
          return <>
            {labels && <h4>{contextLabel(role, labels)}</h4>}
            {contextDetails(role, original.raw, outline)}
          </>
        }} />
        </Disclosure>}
    </MessageFrame>
  )
})

function AssistantTurn({ entries, target, passage }: { entries: MessageView[]; target: number | null; passage?: Transcript["anchor_passage"] }) {
  const blocks: ReactNode[] = []
  let activity: ReactNode[] = []
  let lastActivity = ""
  let calls: string[] = []

  function flush() {
    if (activity.length === 0) return
    if (activity.length === 1) {
      blocks.push(activity[0])
    } else {
      blocks.push(
        <Disclosure
          key={`activity:${lastActivity}`}
          label={<ActivitySummary calls={calls} size={activity.length} />}
          className="activity"
          keepMounted
        >
          {activity}
        </Disclosure>,
      )
    }
    activity = []
    calls = []
  }

  for (const message of entries) {
    const parts = message.parts.filter(part => part.kind !== "text" || part.text.trim())
    // Cite a mixed message from its reply. A tool-only message is cited inside activity.
    const anchor = parts.find((part) => part.kind === "text") ?? parts[0]
    const cited = message.index === target ? passage : undefined
    const citedPart = cited && (parts.find(part => part.position === cited.part) ?? anchor)
    if (!anchor) {
      flush()
      blocks.push(<MessageFrame key={message.id} linked={message.index === target} message={message}>
        {cited ? <CitedPassage text={cited.excerpt} /> : message.index === target && <span className="muted">No visible content</span>}
      </MessageFrame>)
    }
    for (const part of parts) {
      const child = <>
        {cited && citedPart === part && <CitedPassage text={cited.excerpt} />}
        <MessagePart message={message} part={part} />
      </>
      const key = `${message.id}:${part.position}`
      const row = part === anchor ? (
        <MessageFrame key={`part:${key}`} linked={cited ? citedPart === part : message.index === target} message={message} part={part.position}>
          {child}
        </MessageFrame>
      ) : (
        <div key={`part:${key}`} className={citedPart === part ? "linked" : undefined}
          data-part-message={message.index} data-part-index={part.position}>{child}</div>
      )
      if (part.kind === "text" || part.kind === "event" || part.kind === "error" || part.kind === "file" ||
          part.kind === "more_activity" || (part.kind === "tool" && part.failed)) {
        flush()
        blocks.push(row)
        continue
      }
      activity.push(row)
      lastActivity = key
      if (part.kind === "tool") calls.push(part.name)
    }
  }
  flush()

  const agent = entries[0]?.agent ?? entries[0]?.outline?.agent
  return (
    <div className="message assistant-turn" role="group" aria-label={agent ? `Assistant · ${agent}` : "Assistant"}>
      {blocks}
    </div>
  )
}

/** Activity can continue across archived assistant messages until the next visible reply. */
export const TranscriptMessages = memo(function TranscriptMessages({
  transcript,
  target,
  signal,
  reload,
  onCitation,
}: {
  transcript: Transcript
  target: number | null
  signal: AbortSignal
  reload: () => void
  onCitation: (citation: { entry: string; revision: string }) => void
}) {
  const { source_id, session_id, revision, messages } = transcript
  const details = useMemo(() => {
    const path = (index: number) => messageDetailPath({ source_id, session_id, revision }, index)
    const requests = new Map<number, Promise<OriginalMessage>>()
    return {
      path,
      source: source_id,
      citation: (entry: string) => sessionHref(`${source_id}/${session_id}`, undefined, { entry, revision }),
      followCitation: (entry: string) => onCitation({ entry, revision }),
      reload,
      load(index: number) {
        let request = requests.get(index)
        if (!request) {
          request = read<Document>(path(index), signal).then(originalMessage).catch((error: unknown) => {
            requests.delete(index)
            throw error
          })
          requests.set(index, request)
        }
        return request
      },
    }
  }, [source_id, session_id, revision, signal, reload, onCitation])
  const views = useMemo(() => messages.map(message => "timeline" in message ? timelineView(message) :
    messageView(message, "raw" in message ? originalMessage(message.raw) : message)), [messages])
  const passage = target === transcript.anchor_index ? transcript.anchor_passage : undefined
  const rows: ReactNode[] = []
  let turn: MessageView[] = []

  function flush() {
    const last = turn.at(-1)
    if (!last) return
    // Earlier pages can extend a turn at the front without remounting it.
    rows.push(<AssistantTurn key={last.id} entries={turn} target={target} passage={passage} />)
    turn = []
  }

  for (const message of views) {
    if (message.role === "assistant") {
      const previous = turn.at(-1)
      if ((previous?.agent ?? previous?.outline?.agent) !== (message.agent ?? message.outline?.agent)) flush()
      turn.push(message)
    } else {
      flush()
      rows.push(<Message key={message.id} message={message} linked={target === message.index}
        excerpt={target === message.index ? passage?.excerpt : undefined} />)
    }
  }
  flush()
  return <Details.Provider value={details}><div className="messages">{rows}</div></Details.Provider>
})
