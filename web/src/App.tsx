import { Fragment, useCallback, useContext, useEffect, useState } from "react"
import {
  linkedSession,
  sessionHref,
  sessionLink,
  sessionKey,
  title,
  type Citation,
  type Session,
  type SessionPage,
  type Transcript,
} from "./api"
import { Conversation, project } from "./conversation"
import { Icon } from "./icons"
import { Layout, plainClick, usePagedList, useSidebar } from "./shell"
import { ReaderSection } from "./sections"

const groupPreference = "spool.groupSessions"

/** The session archive: recent sessions beside the selected conversation. */
export function App() {
  const { route, navigate, target } = useContext(ReaderSection)
  const [query, setQuery] = useState("")
  const [source, setSource] = useState("")
  const [grouped, setGrouped] = useState(() => {
    try { return localStorage.getItem(groupPreference) === "project" } catch { return false }
  })
  // The source and session the selected reference resolved to, once loaded.
  const [opened, setOpened] = useState<{ reference: string; key: string; session: string }>()
  const requested = linkedSession(route.url.pathname) ?? route.state?.preview ?? null
  const selection = opened && (requested === opened.key || requested === opened.session) ? opened.reference : requested
  const citationQuery = route.state?.preview ? "" : route.url.search
  const sidebar = useSidebar()
  const listPath = `/api/sessions?${new URLSearchParams({ limit: "50", q: query.trim(), ...(source ? { source } : {}) })}`
  const list = usePagedList<SessionPage, Session>({
    path: listPath,
    delay: query.trim() ? 180 : 0,
    items: (page) => page.sessions,
    key: sessionKey,
    next: (cursor) => `${listPath}&cursor=${encodeURIComponent(cursor)}`,
  })
  const sources = list.first?.sources ?? []
  const latest = list.items[0]?.session
  useEffect(() => {
    if (!selection && !list.pending && !query && !source && latest && target === "sessions") {
      navigate(route.url.href, { state: { preview: latest }, replace: true })
    }
  }, [selection, list.pending, query, source, latest, target, navigate, route])

  const selected =
    opened?.reference === selection
      ? list.items.find((session) => sessionKey(session) === opened.key)
      : list.items.find((session) => session.session === selection)

  const openSession = useCallback((reference: string, citation?: Citation) => {
    navigate(sessionHref(reference, undefined, citation))
  }, [navigate])

  const open = useCallback((reference: string, transcript: Transcript) => {
    const key = sessionKey(transcript)
    const { session } = transcript
    setOpened(current => current?.reference === reference && current.key === key && current.session === session
      ? current : { reference, key, session })
  }, [])

  // The server orders the whole archive by activity, or by relevance for a search.
  const order = query.trim() ? "Best match" : "Most recent"
  let position = 0
  function row(session: Session) {
    const reference = session.hit ? sessionKey(session) : session.session
    const citation = session.hit && { ...session.hit, revision: session.revision }
    const index = position++
    return (
      <a
        className={`session-row ${session === selected ? "selected" : ""}`}
        key={sessionKey(session)}
        href={sessionLink(session)}
        aria-label={title(session)}
        aria-current={session === selected ? "page" : undefined}
        onClick={(event) => {
          if (!plainClick(event)) return
          event.preventDefault()
          openSession(reference, citation)
          sidebar.chose()
        }}
        data-tip={`${title(session)}\n${project(session)} · ${session.source_label}${session.hit ? `\n${session.hit.excerpt}` : ""}`}
      >
        <span className="session-row-text">
          <span className="session-title">{title(session)}</span>
          {session.hit && <span className="session-excerpt">{session.hit.excerpt}</span>}
        </span>
        {session.status === "running" && <span className="running-dot" role="img" aria-label="Running" />}
        {index < 10 && <span className="session-digit" aria-hidden="true" data-digit={(index + 1) % 10} />}
      </a>
    )
  }
  return (
    <Layout
      section="sessions"
      sidebar={sidebar}
      search={{ label: "Find a session", value: query, onChange: setQuery }}
      sort={{
        label: "Order by",
        options: [["default", order], ["project", "By project"]],
        value: grouped ? "project" : "default",
        onChange: value => {
          setGrouped(value === "project")
          try { localStorage.setItem(groupPreference, value) } catch { /* Storage is optional. */ }
        },
      }}
      filter={sources.length > 1 || source || (list.loading && !list.first) ? {
        label: "Filter by source",
        options: [["", "All sources"], ...sources.map((item): [string, string] => [item.source_id, item.source_label])],
        value: source,
        onChange: setSource,
      } : undefined}
      list={{
        ...list,
        children: grouped ? Array.from(Map.groupBy(list.items, project), ([name, sessions]) => (
          <Fragment key={name}>
            <div className="project-name"><Icon name="folder" /><span>{name}</span></div>
            {sessions.map(row)}
          </Fragment>
        )) : list.items.map(row),
      }}
      empty={
        <>
          <p>{query || source ? "No matching sessions." : "No sessions yet."}</p>
          {(query || source) && (
            <button
              className="text-button"
              onClick={() => {
                setQuery("")
                setSource("")
              }}
            >
              Clear filters
            </button>
          )}
        </>
      }
    >
      {selection && (
        <Conversation key={selection} reference={selection} sidebar={sidebar}
          citationQuery={citationQuery} hash={route.url.hash} onOpen={open} onNavigate={openSession} />
      )}
    </Layout>
  )
}
