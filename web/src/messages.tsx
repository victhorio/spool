import { memo, useState, type ReactNode } from "react"
import DOMPurify from "dompurify"
import { Marked } from "marked"
import { object, type Document, type Transcript } from "./api"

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
        <span className="chevron" aria-hidden="true">
          ›
        </span>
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

function Attachment({ value }: { value: unknown }) {
  if (!object(value))
    return (
      <Disclosure label="Attachment">
        <Code value={value} />
      </Disclosure>
    )
  return (
    <div className="attachment">
      {typeof value.name === "string" ? value.name : "File attachment"}
      <span>{typeof value.mime === "string" ? value.mime : ""}</span>
    </div>
  )
}

function Tool({ tool }: { tool: Document }) {
  const { state } = tool
  if (
    !object(state) ||
    typeof tool.name !== "string" ||
    !(typeof state.input === "string" || object(state.input))
  )
    return (
      <Disclosure label="Tool data">
        <Code value={tool} />
      </Disclosure>
    )
  const input =
    typeof state.input === "string"
      ? state.input
      : Object.entries(state.input).find(([key]) =>
          ["filePath", "path", "command", "pattern", "query", "url"].includes(key),
        )?.[1]
  return (
    <Disclosure
      className={state.status === "error" ? "tool failed" : "tool"}
      label={
        <>
          <span className="tool-name">{tool.name}</span>
          {typeof input === "string" && <span className="tool-preview">{input}</span>}
        </>
      }
      meta={state.status === "error" ? "Failed" : undefined}
    >
      <ToolDetails state={state} />
    </Disclosure>
  )
}

function ToolDetails({ state }: { state: Document }) {
  return (
    <>
      <h4>Input</h4>
      <Code value={state.input} />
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
              <Attachment key={index} value={content} />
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

type Body = { className: string; children: ReactNode }

const raw = (message: Document): Body => ({
  className: "message context-message",
  children: (
    <Disclosure label="Raw message">
      <Code value={message} />
    </Disclosure>
  ),
})

function body(message: Document): Body | null {
  if (message.type === "user") {
    if (typeof message.text !== "string") return raw(message)
    return {
      className: "message user-message",
      children: (
        <div className="user-prompt">
          <div className="message-label" aria-hidden="true">
            You
          </div>
          <div className="user-text">{message.text}</div>
          {Array.isArray(message.files) &&
            message.files.map((file: unknown, index) => <Attachment key={index} value={file} />)}
        </div>
      ),
    }
  }
  if (message.type === "assistant") return raw(message)
  if (message.type === "compaction")
    return {
      className: "message context-message",
      children: (
        <Disclosure
          label={
            message.status === "failed"
              ? "Compaction failed"
              : message.status === "completed"
                ? "Context compacted"
                : "Compaction"
          }
          meta={typeof message.reason === "string" ? message.reason : undefined}
        >
          {typeof message.summary === "string" ? (
            <Markdown text={message.summary} />
          ) : (
            <Code value={message.error ?? message} />
          )}
        </Disclosure>
      ),
    }
  if (message.type === "synthetic" || message.type === "system") {
    if (typeof message.text !== "string") return raw(message)
    return {
      className: "message context-message",
      children: (
        <Disclosure
          label={
            typeof message.description === "string"
              ? message.description
              : message.type === "system"
                ? "System instructions"
                : "Context"
          }
        >
          <Markdown text={message.text} />
        </Disclosure>
      ),
    }
  }
  if (message.type === "shell") {
    if (typeof message.command !== "string") return raw(message)
    return {
      className: "message context-message",
      children: (
        <Disclosure
          label={
            <>
              <span className="tool-name">Shell</span>
              <span className="tool-preview">{message.command}</span>
            </>
          }
          meta={typeof message.status === "string" ? message.status : undefined}
        >
          <Code value={message.command} />
          {message.output !== undefined && (
            <Code
              value={
                object(message.output) && typeof message.output.output === "string"
                  ? message.output.output
                  : message.output
              }
            />
          )}
        </Disclosure>
      ),
    }
  }
  if (message.type === "idle") return null
  const label =
    message.type === "agent-switched" && typeof message.agent === "string"
      ? `Agent · ${message.agent}`
      : message.type === "model-switched" &&
          object(message.model) &&
          typeof message.model.id === "string"
        ? `Model · ${message.model.id}`
        : message.type === "location-switched"
          ? "Location changed"
          : message.type === "skill"
            ? "Skill activated"
            : "Session event"
  return {
    className: "session-event",
    children: (
      <Disclosure label={label}>
        <Code value={message} />
      </Disclosure>
    ),
  }
}

type ArchivedMessage = Transcript["messages"][number]
type MessageLink = { index: number; linked: boolean; message: ArchivedMessage }

function MessageFrame({
  index,
  linked,
  message,
  className = "",
  children,
}: MessageLink & { className?: string; children: ReactNode }) {
  return (
    <article
      id={String(index)}
      className={`message-frame ${className}${linked ? " linked" : ""}`}
      data-message-id={message.id}
      aria-label={message.type === "user" ? "Your message" : undefined}
    >
      <a className="message-link" href={`#${index}`} aria-label={`Link to message ${index}`}>
        #{index}
      </a>
      {children}
    </article>
  )
}

const Message = memo(function Message(props: MessageLink) {
  const content = body(props.message)
  return content && (
    <MessageFrame {...props} className={content.className}>
      {content.children}
    </MessageFrame>
  )
})

type AssistantMessage = ArchivedMessage & { content: unknown[] }
type AssistantEntry = { index: number; message: AssistantMessage }

function isAssistant(message: ArchivedMessage): message is AssistantMessage {
  return message.type === "assistant" && Array.isArray(message.content)
}

function isText(part: unknown): part is { type: "text"; text: string } {
  return object(part) && part.type === "text" && typeof part.text === "string"
}

function AssistantTurn({ entries, target }: { entries: AssistantEntry[]; target: number | null }) {
  const blocks: ReactNode[] = []
  let activity: ReactNode[] = []
  let lastActivity = ""
  let tools = 0
  let thoughts = 0
  let failures = 0

  function flush() {
    if (activity.length === 0) return
    if (activity.length === 1) {
      blocks.push(activity[0])
    } else {
      const counts: string[] = []
      if (tools) counts.push(`${tools} tool ${tools === 1 ? "call" : "calls"}`)
      if (thoughts) counts.push(`${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}`)
      blocks.push(
        <Disclosure
          key={`activity:${lastActivity}`}
          label={counts.join(" · ")}
          className={failures ? "activity failed" : "activity"}
          meta={failures ? `${failures} failed` : undefined}
          keepMounted
        >
          {activity}
        </Disclosure>,
      )
    }
    activity = []
    tools = thoughts = failures = 0
  }

  for (const { message, index } of entries) {
    const { content } = message
    // Cite a mixed message from its reply. A tool-only message is cited inside activity.
    const reply = content.findIndex((part) => isText(part) && part.text.trim() !== "")
    let hasAnchor = false
    function append(position: number, child: ReactNode, kind?: "tool" | "thought", failed = false) {
      const key = `${message.id}:${position}`
      const citeHere = reply === -1 ? !hasAnchor : reply === position
      hasAnchor ||= citeHere
      const row = citeHere ? (
        <MessageFrame key={`part:${key}`} index={index} linked={index === target} message={message}>
          {child}
        </MessageFrame>
      ) : (
        <div key={`part:${key}`}>{child}</div>
      )
      if (!kind) {
        flush()
        blocks.push(row)
        return
      }
      activity.push(row)
      lastActivity = key
      if (kind === "tool") tools++
      else thoughts++
      if (failed) failures++
    }

    for (const [position, part] of content.entries()) {
      if (isText(part)) {
        if (part.text.trim()) append(position, <Markdown text={part.text} />)
      } else if (object(part) && part.type === "reasoning" && typeof part.text === "string") {
        append(
          position,
          <Disclosure label="Thinking">
            <Markdown text={part.text} />
          </Disclosure>,
          "thought",
        )
      } else if (object(part) && part.type === "tool") {
        append(position, <Tool tool={part} />, "tool", object(part.state) && part.state.status === "error")
      } else {
        append(
          position,
          <Disclosure label="Message content">
            <Code value={part} />
          </Disclosure>,
        )
      }
    }
    if (message.error)
      append(
        content.length,
        <Disclosure label="Assistant error" className="failed">
          <Code value={message.error} />
        </Disclosure>,
      )
    if (!hasAnchor) append(content.length, null)
  }
  flush()

  const agent = entries[0]?.message.agent
  return (
    <div className="message assistant-turn">
      <div className="message-label">
        <span className="assistant-mark" aria-hidden="true">
          ✳
        </span>
        Assistant
        {typeof agent === "string" && <span className="agent-label">{agent}</span>}
      </div>
      {blocks}
    </div>
  )
}

/** Activity can continue across archived assistant messages until the next visible reply. */
export const TranscriptMessages = memo(function TranscriptMessages({
  messages,
  firstIndex,
  target,
}: {
  messages: ArchivedMessage[]
  firstIndex: number
  target: number | null
}) {
  const rows: ReactNode[] = []
  let turn: AssistantEntry[] = []

  function flush() {
    const last = turn.at(-1)
    if (!last) return
    // Earlier pages can extend a turn at the front without remounting it.
    rows.push(<AssistantTurn key={last.message.id} entries={turn} target={target} />)
    turn = []
  }

  for (const [offset, message] of messages.entries()) {
    const index = firstIndex + offset
    if (isAssistant(message)) {
      turn.push({ index, message })
    } else {
      flush()
      rows.push(<Message key={message.id} message={message} index={index} linked={target === index} />)
    }
  }
  flush()
  return <div className="messages">{rows}</div>
})
