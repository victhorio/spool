import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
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
  sameSessionReference,
  sendMessage,
  sessionHref,
  sessionKey,
  sessionPath,
  title,
  type Session,
  type Transcript,
} from "./api"
import { Disclosure, TranscriptMessages } from "./messages"
import { EvidenceSearch } from "./evidence-search"
import { Topbar, plainClick, type useSidebar } from "./shell"
import { HeaderInfo } from "./tooltips"
import { Icon } from "./icons"
import { TranscriptDownload } from "./transcript-download"
import { useSectionReady } from "./sections"

export function project(session: Session): string {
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

/** The one-based message index in the URL fragment, such as `#12`. */
function linkedIndex(hash: string): number | null {
  const index = /^#([1-9][0-9]{0,5})$/.exec(hash)?.[1]
  return index ? Number(index) : null
}

const statusLabels = { running: "Running", idle: "Online", offline: undefined, unmanaged: undefined } as const
const unmanagedNote = "This conversation was opened outside Spool. You can search and read it here."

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
  sidebar,
  citationQuery,
  hash,
  onOpen,
  onNavigate,
}: {
  reference: string
  sidebar: ReturnType<typeof useSidebar>
  citationQuery: string
  hash: string
  onOpen: (reference: string, transcript: Transcript) => void
  onNavigate: (href: string) => void
}) {
  const [loaded, setLoaded] = useState<{ reference: string; citationQuery: string; transcript: Transcript }>()
  const [failed, setFailed] = useState(false)
  const current = loaded && (loaded.reference === reference || sameSessionReference(reference, loaded.transcript))
    ? loaded.transcript : undefined
  const transcript = failed ? undefined : current
  const [loading, setLoading] = useState(true)
  useSectionReady(!loading && (!sidebar.mobile || !sidebar.open))
  const [error, setError] = useState("")
  const [candidates, setCandidates] = useState<string[]>()
  const [attempt, setAttempt] = useState(0)
  const [loadingMore, setLoadingMore] = useState<"earlier" | "later">()
  const [stale, setStale] = useState(false)
  const [unreachable, setUnreachable] = useState<{
    session: string
    status: "offline" | "unmanaged"
    load: AbortController | null
  }>()
  // The old page can stay visible while another citation loads, but its highlight cannot.
  const target = loaded?.citationQuery === citationQuery ? transcript?.anchor_index ?? linkedIndex(hash) : null
  const reached = useRef<HTMLElement | null>(null)
  const pageDirection = useRef<"earlier" | "later" | undefined>(undefined)
  const lifetime = useRef<AbortController | null>(null)
  const column = useRef<HTMLDivElement>(null)
  // Distance from the bottom to keep while earlier messages are added above; null opens at the end.
  const fromBottom = useRef<number | null>(null)
  // A legacy name can become ambiguous while open. Once resolved, keep requests on that source.
  const requestReference = useEffectEvent(() => current?.session ?? reference)
  const reload = useCallback(() => {
    if (new URLSearchParams(citationQuery).has("revision")) onNavigate(sessionHref(current?.session ?? reference))
    else setAttempt((attempt) => attempt + 1)
  }, [onNavigate, citationQuery, current?.session, reference])
  const follow = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    if (!plainClick(event)) return
    event.preventDefault()
    onNavigate(event.currentTarget.href)
  }, [onNavigate])
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    setError("")
    setCandidates(undefined)
    setFailed(false)
    setStale(false)
    setLoading(true)
    setLoadingMore(undefined)
    reached.current = null
    pageDirection.current = undefined
    fromBottom.current = 0
    const citation = new URLSearchParams(citationQuery)
    citation.set("view", "timeline")
    void read<Transcript>(`${sessionPath(requestReference())}?${citation}`, controller.signal)
      .then((transcript) => {
        if (controller.signal.aborted) return
        setUnreachable(rejected => rejected?.load === controller ? rejected : undefined)
        setLoaded({ reference, citationQuery, transcript })
        onOpen(reference, transcript)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setFailed(true)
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

  useEffect(() => { reached.current = null }, [hash])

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
    if (!transcript) return
    const cursor = direction === "earlier" ? transcript.earlier_cursor : transcript.later_cursor
    if (!cursor || loadingMore || stale || loading) return
    setLoadingMore(direction)
    pageDirection.current = direction
    setError("")
    const signal = lifetime.current!.signal
    try {
      const page = await read<Transcript>(
        `${sessionPath(transcript.session)}?view=timeline&cursor=${encodeURIComponent(cursor)}`,
        signal,
      )
      if (signal.aborted) return
      if (direction === "earlier") {
        const element = column.current!
        fromBottom.current = element.scrollHeight - element.clientHeight - element.scrollTop
      }
      setLoaded({
        reference, citationQuery,
        transcript: direction === "earlier"
          ? { ...transcript, status: page.status, first_index: page.first_index, earlier_cursor: page.earlier_cursor, messages: [...page.messages, ...transcript.messages] }
          : { ...transcript, status: page.status, later_cursor: page.later_cursor, messages: [...transcript.messages, ...page.messages] },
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

  const related = !!(transcript?.parent_session || transcript?.fork_session || transcript?.children)
  const transcriptKey = transcript && `${sessionKey(transcript)}/${transcript.revision}`
  const status = unreachable?.session === transcript?.session ? unreachable?.status : transcript?.status
  const statusLabel = status && statusLabels[status]
  return <>
    <Topbar sidebar={sidebar} section="sessions" title={transcript && title(transcript)}>
      {transcript && <>
        {statusLabel && <span className="session-status">{statusLabel}</span>}
        {transcript.anchor_index && target && (
          <a className="icon-button" aria-label="Latest conversation" data-tip="Latest conversation"
            href={sessionHref(transcript.session)} onClick={follow}>
            <Icon name="latest" />
          </a>
        )}
        <HeaderInfo label="Session details" interactive={related}>
          <strong>{title(transcript)}</strong>
          <span>{project(transcript)} · {transcript.source_label}</span>
          <time dateTime={new Date(updated(transcript)).toISOString()}>
            Updated {new Intl.DateTimeFormat(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
            }).format(updated(transcript))}
          </time>
          {related && (
            <nav className="conversation-lineage" aria-label="Related sessions">
              {transcript.parent_session && (
                <a
                  href={sessionHref(transcript.parent_session)}
                  onClick={follow}
                >
                  <span aria-hidden="true">↖</span> Parent session
                </a>
              )}
              {transcript.fork_session && (
                <a href={sessionHref(transcript.fork_session)} onClick={follow}>
                  <span aria-hidden="true">↖</span> Forked from
                </a>
              )}
              {transcript.children && (
                <Disclosure label="Child sessions">
                  <ul>
                    {transcript.children.sessions.map(({ session, title }) => (
                      <li key={session}>
                        <a href={sessionHref(session)} onClick={follow}>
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
        </HeaderInfo>
        <EvidenceSearch key={`search-${transcriptKey}`} transcript={transcript} onFollow={follow} />
        <TranscriptDownload key={transcriptKey} transcript={transcript} />
      </>}
    </Topbar>
    <div className="conversation-scroll" ref={column}>
      <div className="conversation" aria-label="Conversation" aria-busy={loading}>
        {loading && (
          <p className="loading-note" role="status">
            Opening conversation…
          </p>
        )}
        {error && (
          <div className="error-state" role="alert">
            <p>{error}</p>
            {candidates ? (
              <ul className="candidates">
                {candidates.map((candidate) => (
                  <li key={candidate}>
                    <a href={sessionHref(candidate) + citationQuery + hash} onClick={follow}>{candidate}</a>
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
            key={transcriptKey}
            transcript={transcript}
            target={target}
            signal={lifetime.current!.signal}
            reload={reload}
            onFollow={follow}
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
        {/* Keep the draft while a different reference resolves to the same session. */}
        <Composer key={loaded && sessionKey(loaded.transcript)}
          session={statusLabel ? transcript?.session : undefined}
          unmanaged={status === "unmanaged"}
          onUnreachable={(session, status) => setUnreachable({ session, status, load: lifetime.current })} />
      </div>
    </div>
  </>
})

function Composer({ session, unmanaged, onUnreachable }: {
  session?: string
  unmanaged: boolean
  onUnreachable: (session: string, status: "offline" | "unmanaged") => void
}) {
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<{ error: boolean; text: string }>()
  const [lostConnection, setLostConnection] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!session || !text.trim() || busy) return
    setBusy(true)
    setOutcome(undefined)
    try {
      await sendMessage(session, text)
      setText((current) => current === text ? "" : current)
      setOutcome({ error: false, text: "Queued. Reload to see the message once it’s saved." })
    } catch (error) {
      const code = error instanceof ArchiveError ? error.code : undefined
      if (code === "session_offline" || code === "session_unmanaged") {
        setLostConnection(true)
        onUnreachable(session, code === "session_offline" ? "offline" : "unmanaged")
      } else {
        setOutcome({ error: true, text: "Couldn’t send the message. Please try again." })
      }
    } finally {
      setBusy(false)
    }
  }

  if (unmanaged) return <p className="read-only-note" role={lostConnection ? "alert" : undefined}>{unmanagedNote}</p>
  if (!session) return lostConnection
    ? <p className="read-only-note" role="alert">Message not sent. This session is no longer reachable.</p>
    : null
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
