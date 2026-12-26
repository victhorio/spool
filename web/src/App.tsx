import { useCallback, useEffect, useState } from "react"
import {
  linkedSession,
  sessionHref,
  sessionKey,
  type Citation,
  type Session,
  type SessionPage,
  type Transcript,
} from "./api"
import { Conversation, title } from "./conversation"
import { ArchiveIcon, Layout, SpoolMark, plainClick, usePagedList, useSidebar } from "./shell"

/** The session archive: recent sessions beside the selected conversation. */
export function App() {
  const [query, setQuery] = useState("")
  const [source, setSource] = useState("")
  const [selection, setSelection] = useState(linkedSession)
  const [citationQuery, setCitationQuery] = useState(() => window.location.search)
  // The source and session the selected reference resolved to, once loaded.
  const [opened, setOpened] = useState<{ reference: string; key: string }>()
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

  useEffect(() => {
    const onPopState = () => {
      const reference = linkedSession()
      setSelection(reference === opened?.key ? opened.reference : reference)
      setCitationQuery(window.location.search)
    }
    window.addEventListener("popstate", onPopState)
    return () => window.removeEventListener("popstate", onPopState)
  }, [opened])

  const selected =
    opened?.reference === selection
      ? list.items.find((session) => sessionKey(session) === opened.key)
      : list.items.find((session) => session.session === selection)

  const navigate = useCallback((reference: string | null, citation?: Citation) => {
    window.history.pushState(null, "", reference ? sessionHref(reference, undefined, citation) : "/")
    setSelection(reference === opened?.key ? opened.reference : reference)
    setCitationQuery(window.location.search)
  }, [opened])

  const open = useCallback((reference: string, transcript: Transcript) => {
    const key = sessionKey(transcript)
    setOpened(current => current?.reference === reference && current.key === key ? current : { reference, key })
  }, [])

  return (
    <Layout
      section="sessions"
      sidebar={sidebar}
      label="Session archive"
      listLabel="Sessions"
      onHome={() => navigate(null)}
      search={{ label: "Find a session", value: query, onChange: setQuery }}
      controls={
        sources.length > 1 && (
          <select
            className="source-filter"
            aria-label="Filter by source"
            value={source}
            onChange={(event) => setSource(event.target.value)}
          >
            <option value="">All sources</option>
            {sources.map(({ source_id, source_label }) => (
              <option key={source_id} value={source_id}>
                {source_label}
              </option>
            ))}
          </select>
        )
      }
      list={{
        ...list,
        children: list.items.map((session) => {
          const reference = session.hit ? sessionKey(session) : session.session
          const citation = session.hit && { ...session.hit, revision: session.revision }
          return (
            <a
              className={`session-row ${session === selected ? "selected" : ""}`}
              key={sessionKey(session)}
              href={sessionHref(reference, undefined, citation)}
              aria-label={title(session)}
              aria-current={session === selected ? "page" : undefined}
              onClick={(event) => {
                if (!plainClick(event)) return
                event.preventDefault()
                navigate(reference, citation)
                sidebar.chose()
              }}
              title={`${title(session)}\n${session.hit?.excerpt ?? session.source_label}`}
            >
              <ArchiveIcon section="sessions" />
              <span className="session-row-text">
                <span className="session-title">{title(session)}</span>
                {session.hit && <span className="session-excerpt">{session.hit.excerpt}</span>}
              </span>
              {session.status === "running" && (
                <span className="running-dot" role="img" aria-label="Running" />
              )}
            </a>
          )
        }),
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
      footer={
        <>
          <span>
            {list.loading
              ? "Loading archive…"
              : `${list.items.length.toLocaleString()} ${list.more ? "shown" : "sessions"}`}
          </span>
          <span>
            {sources.length} {sources.length === 1 ? "source" : "sources"}
          </span>
        </>
      }
      title={selected ? title(selected) : selection ? "Session" : undefined}
    >
      {selection ? (
        <Conversation key={selection} reference={selection} citationQuery={citationQuery} onOpen={open} onNavigate={navigate} />
      ) : (
        <div className="empty-state">
          <SpoolMark large />
          <h1>A little less lost.</h1>
          <p>Your conversations, kept together.</p>
          <button className="text-button" onClick={sidebar.focusSearch}>
            Find a session <span aria-hidden="true">↗</span>
          </button>
        </div>
      )}
    </Layout>
  )
}
