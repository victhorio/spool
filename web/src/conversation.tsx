import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react"
import {
  ArchiveError,
  object,
  read,
  sendMessage,
  sessionHref,
  sessionKey,
  sessionPath,
  type Citation,
  type Session,
  type Transcript,
} from "./api"
import { Disclosure, TranscriptMessages } from "./messages"
import { EvidenceSearch } from "./evidence-search"
import { plainClick } from "./shell"
import { TranscriptDownload } from "./transcript-download"

function project(session: Session): string {
  const directory = object(session.info.location) && session.info.location.directory
  return typeof directory === "string"
    ? directory.split(/[\\/]/).filter(Boolean).at(-1) || "Other sessions"
    : "Other sessions"
}

function updated(session: Session): number {
  const time = object(session.info.time) && session.info.time.updated
  return typeof time === "number" && Number.isFinite(time) && Math.abs(time) <= 8.64e15
    ? time
    : Date.parse(session.received_at)
}

export function title(session: Session): string {
  return typeof session.info.title === "string"
    ? session.info.title.trim() || "Untitled session"
    : "Untitled session"
}

/** The one-based message index in the URL fragment, such as `#12`. */
function linkedIndex(): number | null {
  const index = /^#([1-9][0-9]{0,5})$/.exec(window.location.hash)?.[1]
  return index ? Number(index) : null
}

const statusLabels = { running: "Running", idle: "Online" } as const

function errorText(error: unknown): string {
  if (error instanceof ArchiveError) {
    if (error.candidates) return "More than one source archived a session with this ID. Choose one:"
    if (error.code === "passage_changed") return "This passage changed. Open the latest conversation to search again."
    if (error.code === "timeline_pending") return "This passage is being indexed. Try again shortly."
    if (error.status === 409) return "This session changed. Reload it to read the latest version."
    if (error.status === 404) return "This session is no longer in the archive."
  }
  return "Couldn’t load the archive. Please try again."
}

export const Conversation = memo(function Conversation({
  reference,
  citationQuery,
  onOpen,
  onNavigate,
}: {
  reference: string
  citationQuery: string
  onOpen: (reference: string, transcript: Transcript) => void
  onNavigate: (reference: string, citation?: Citation) => void
}) {
  const [transcript, setTranscript] = useState<Transcript>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [candidates, setCandidates] = useState<string[]>()
  const [attempt, setAttempt] = useState(0)
  const [loadingMore, setLoadingMore] = useState<"earlier" | "later">()
  const [stale, setStale] = useState(false)
  const [target, setTarget] = useState(linkedIndex)
  const reached = useRef<HTMLElement | null>(null)
  const pageDirection = useRef<"earlier" | "later" | undefined>(undefined)
  const lifetime = useRef<AbortController | null>(null)
  const column = useRef<HTMLDivElement>(null)
  // Distance from the bottom to keep while earlier messages are added above; null opens at the end.
  const fromBottom = useRef<number | null>(null)
  // A reference can become ambiguous while this view is open. After the first
  // resolution, paging, reloads and the draft all stay on the same source.
  const resolved = useRef(reference)
  const reload = useCallback(() => {
    if (new URLSearchParams(window.location.search).has("revision")) onNavigate(resolved.current)
    else setAttempt((attempt) => attempt + 1)
  }, [onNavigate])
  const cite = useCallback((citation: Citation) => onNavigate(resolved.current, citation), [onNavigate])
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    setError("")
    setCandidates(undefined)
    setStale(false)
    setLoading(true)
    setLoadingMore(undefined)
    reached.current = null
    pageDirection.current = undefined
    fromBottom.current = 0
    const citation = new URLSearchParams(citationQuery)
    citation.set("view", "timeline")
    void read<Transcript>(`${sessionPath(resolved.current)}?${citation}`, controller.signal)
      .then((transcript) => {
        if (controller.signal.aborted) return
        resolved.current = sessionKey(transcript)
        setTarget(transcript.anchor_index ?? linkedIndex())
        setTranscript(transcript)
        onOpen(reference, transcript)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setTranscript(undefined)
        setError(errorText(error))
        if (error instanceof ArchiveError) {
          setCandidates(error.candidates)
          setStale(error.code === "session_changed" || error.code === "passage_changed")
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [reference, citationQuery, attempt, onOpen])

  useEffect(() => {
    const onHashChange = () => {
      reached.current = null
      setTarget(linkedIndex())
    }
    window.addEventListener("hashchange", onHashChange)
    return () => window.removeEventListener("hashchange", onHashChange)
  }, [])

  // A session opens at its end; adding earlier messages keeps what is in view in place.
  useLayoutEffect(() => {
    const element = column.current
    if (!transcript || !element || fromBottom.current === null) return
    element.scrollTop = element.scrollHeight - element.clientHeight - fromBottom.current
    fromBottom.current = null
  }, [transcript])

  // A linked message may be before the latest page: keep loading until it is shown.
  useEffect(() => {
    if (!transcript || !target || loading) return
    if (target < transcript.first_index) {
      if (transcript.earlier_cursor && !error) void more("earlier")
      return
    }
    // Prepending a page can move the linked message into a newly grouped disclosure.
    const anchor = transcript.anchor_index === target ? transcript.anchor_passage : undefined
    const part = anchor?.part == null ? null : column.current?.querySelector<HTMLElement>(
      `[data-part-message="${target}"][data-part-index="${anchor.part}"]`,
    )
    const message = part ?? column.current?.querySelector<HTMLElement>(`[id="${target}"]`)
    const excerpt = anchor && message?.querySelector<HTMLElement>("[data-cited-passage]")
    const landing = excerpt || message
    if (!message || !landing || reached.current === landing) return
    reached.current = landing
    for (let container = message.closest<HTMLDetailsElement>("details"); container;
      container = container.parentElement?.closest<HTMLDetailsElement>("details") ?? null) container.open = true
    const event = anchor && anchor.kind !== "speech"
    const detail = (anchor?.part == null && event ? message : part)?.querySelector<HTMLDetailsElement>("details")
    if (detail) detail.open = true
    landing.scrollIntoView({ block: "start" })
  }, [transcript, target, error, loading])

  async function more(direction: "earlier" | "later") {
    const cursor = direction === "earlier" ? transcript?.earlier_cursor : transcript?.later_cursor
    if (!cursor || loadingMore || stale || loading) return
    setLoadingMore(direction)
    pageDirection.current = direction
    setError("")
    const signal = lifetime.current!.signal
    try {
      const page = await read<Transcript>(
        `${sessionPath(resolved.current)}?view=timeline&cursor=${encodeURIComponent(cursor)}`,
        signal,
      )
      if (signal.aborted) return
      if (direction === "earlier") {
        const element = column.current!
        fromBottom.current = element.scrollHeight - element.clientHeight - element.scrollTop
      }
      setTranscript(current => {
        if (!current) return current
        return direction === "earlier"
          ? { ...current, first_index: page.first_index, earlier_cursor: page.earlier_cursor, messages: [...page.messages, ...current.messages] }
          : { ...current, later_cursor: page.later_cursor, messages: [...current.messages, ...page.messages] }
      })
    } catch (error) {
      if (!signal.aborted) {
        setError(errorText(error))
        setStale(error instanceof ArchiveError && error.status === 409)
      }
    } finally {
      if (!signal.aborted) setLoadingMore(undefined)
    }
  }

  function follow(event: MouseEvent<HTMLAnchorElement>, reference: string) {
    if (!plainClick(event)) return
    event.preventDefault()
    onNavigate(reference)
  }

  return (
    <div className="conversation-scroll" ref={column}>
      <div className="conversation" aria-label="Conversation" aria-busy={loading}>
        {loading && (
          <p className="loading-note" role="status">
            Opening conversation…
          </p>
        )}
        {transcript && (
          <>
            <div className="conversation-heading">
              <p className="conversation-project">{project(transcript)}</p>
              <h1>{title(transcript)}</h1>
              <div className="conversation-meta">
                <span>{transcript.source_label}</span>
                <span aria-hidden="true">·</span>
                <time dateTime={new Date(updated(transcript)).toISOString()}>
                  {new Intl.DateTimeFormat(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(updated(transcript))}
                </time>
                {transcript.status !== "offline" && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="session-status">{statusLabels[transcript.status]}</span>
                  </>
                )}
                {transcript.anchor_index && (
                  <a href={sessionHref(sessionKey(transcript))} onClick={(event) => follow(event, sessionKey(transcript))}>
                    Latest conversation
                  </a>
                )}
                <TranscriptDownload key={transcript.revision} transcript={transcript} />
              </div>
              <EvidenceSearch key={transcript.revision} transcript={transcript} onCitation={cite} />
              {(transcript.parent_session || transcript.fork_session || transcript.children) && (
                <nav className="conversation-lineage" aria-label="Related sessions">
                  {transcript.parent_session && (
                    <a
                      href={sessionHref(transcript.parent_session)}
                      onClick={(event) => follow(event, transcript.parent_session!)}
                    >
                      <span aria-hidden="true">↖</span> Parent session
                    </a>
                  )}
                  {transcript.fork_session && (
                    <a href={sessionHref(transcript.fork_session)} onClick={(event) => follow(event, transcript.fork_session!)}>
                      <span aria-hidden="true">↖</span> Forked from
                    </a>
                  )}
                  {transcript.children && (
                    <Disclosure label="Child sessions">
                      <ul>
                        {transcript.children.sessions.map(({ session, title }) => (
                          <li key={session}>
                            <a href={sessionHref(session)} onClick={(event) => follow(event, session)}>
                              {title}
                            </a>
                          </li>
                        ))}
                      </ul>
                      {transcript.children.more && (
                        <p>Showing the {transcript.children.sessions.length} most recent child sessions.</p>
                      )}
                    </Disclosure>
                  )}
                </nav>
              )}
            </div>
          </>
        )}
        {error && (
          <div className="error-state" role="alert">
            <p>{error}</p>
            {candidates ? (
              <ul className="candidates">
                {candidates.map((candidate) => (
                  <li key={candidate}>
                    <a href={sessionHref(candidate) + window.location.hash}>{candidate}</a>
                  </li>
                ))}
              </ul>
            ) : (
              <button
                className="subtle-button"
                onClick={() => {
                  if (transcript && !stale && pageDirection.current) {
                    void more(pageDirection.current)
                  } else if (stale) reload()
                  else setAttempt(attempt => attempt + 1)
                }}
              >
                {stale ? "Reload session" : "Try again"}
              </button>
            )}
          </div>
        )}
        {transcript?.earlier_cursor && !stale && !error && (
          <button
            className="load-more subtle-button"
            disabled={!!loadingMore || loading}
            onClick={() => void more("earlier")}
          >
            {loadingMore === "earlier" ? "Loading…" : "Show earlier messages"}
            <span aria-hidden="true">↑</span>
          </button>
        )}
        {transcript && (
          <TranscriptMessages
            key={`${sessionKey(transcript)}/${transcript.revision}`}
            transcript={transcript}
            target={target}
            signal={lifetime.current!.signal}
            reload={reload}
            onCitation={cite}
          />
        )}
        {transcript?.later_cursor && !stale && !error && (
          <button className="load-more subtle-button" disabled={!!loadingMore || loading} onClick={() => void more("later")}>
            {loadingMore === "later" ? "Loading…" : "Show later messages"}
            <span aria-hidden="true">↓</span>
          </button>
        )}
        {transcript?.messages.length === 0 && (
          <p className="loading-note">No settled messages in this session yet.</p>
        )}
        <Composer session={transcript && transcript.status !== "offline" ? sessionKey(transcript) : undefined} />
      </div>
    </div>
  )
})

/** Sends the owner's message to a session whose machine is online. */
function Composer({ session }: { session?: string }) {
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<{ error: boolean; text: string }>()

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!session || !text.trim() || busy) return
    setBusy(true)
    setOutcome(undefined)
    try {
      await sendMessage(session, text)
      setText((current) => current === text ? "" : current)
      setOutcome({ error: false, text: "Sent. Reload to see it once the session saves it." })
    } catch (error) {
      setOutcome({
        error: true,
        text:
          error instanceof ArchiveError && error.code === "session_offline"
            ? "This session’s machine is offline."
            : "Couldn’t send the message. Please try again.",
      })
    } finally {
      setBusy(false)
    }
  }

  if (!session) return null
  return (
    <form className="composer" onSubmit={submit}>
      <textarea
        aria-label="Message"
        placeholder="Message this session…"
        rows={3}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            event.currentTarget.form?.requestSubmit()
          }
        }}
      />
      <div className="composer-row">
        <p
          className={outcome?.error ? "composer-note problem" : "composer-note"}
          role={outcome?.error ? "alert" : "status"}
        >
          {outcome?.text}
        </p>
        <button type="submit" disabled={busy || !text.trim()}>
          Send
        </button>
      </div>
    </form>
  )
}
