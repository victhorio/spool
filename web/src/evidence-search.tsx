import { useEffect, useRef, useState, type FormEvent } from "react"
import { ArchiveError, read, sessionHref, sessionKey, type Citation, type Transcript } from "./api"
import { Icon } from "./icons"
import { plainClick } from "./shell"

type EvidencePage = {
  matches: { entry: string; index: number; kind: string; read_cursor: string; excerpt: string }[]
  next_cursor: string | null
  coverage?: { pending: boolean; incomplete: boolean }
}

type Props = { transcript: Transcript; onCitation: (citation: Extract<Citation, { passage: string }>) => void }

// Tool excerpts include the archive's field names. Prefer the line with the most search terms.
function matchingLine(excerpt: string, query: string) {
  const terms = query.trim().split(/\s+/).map(term => term.toLowerCase())
  const lines = excerpt.split("\n")
  let best = ""
  let score = 0
  for (const line of lines) {
    const lower = line.toLowerCase()
    const hits = terms.filter(term => lower.includes(term)).length
    if (hits > score) {
      best = line.trim()
      score = hits
    }
  }
  return score === terms.length ? best : excerpt
}

function Match({ excerpt, query }: { excerpt: string; query: string }) {
  const line = matchingLine(excerpt, query)
  const terms = query.trim().split(/\s+/).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  const pattern = new RegExp(`(${terms.join("|")})`, "iu")
  const start = line.search(pattern)
  const preview = start > 48 ? "…" + line.slice(start - 48).trimStart() : line
  return preview.split(pattern).map((text, index) => index % 2 ? <mark key={index}>{text}</mark> : text)
}

export function EvidenceSearch(props: Props) {
  const panel = useRef<HTMLDivElement>(null)
  return <>
    <button className="icon-button" aria-label="Search this transcript" data-tip="Search this transcript"
      popoverTarget="evidence-search"><Icon name="search" size={18} /></button>
    <div ref={panel} popover="auto" id="evidence-search" className="evidence-search"
      onToggle={event => {
        if (event.newState === "open") panel.current?.querySelector("input")?.select()
      }}>
      <SearchForm transcript={props.transcript} onCitation={citation => {
        panel.current?.hidePopover()
        props.onCitation(citation)
      }} />
    </div>
  </>
}

function SearchForm({ transcript, onCitation }: Props) {
  const [query, setQuery] = useState("")
  const [result, setResult] = useState<EvidencePage>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])

  const session = sessionKey(transcript)
  async function search(terms: string, cursor?: string) {
    if (!terms) return
    active.current?.abort()
    const request = new AbortController()
    active.current = request
    setBusy(true)
    setError("")
    if (!cursor) setResult(undefined)
    try {
      const params = new URLSearchParams(cursor ? { cursor } : { session, revision: transcript.revision, q: terms })
      const page = await read<EvidencePage>(`/api/session-evidence?${params}`, request.signal)
      if (!request.signal.aborted) {
        setResult(previous => ({ ...page, matches: cursor && previous ? [...previous.matches, ...page.matches] : page.matches }))
      }
    } catch (error) {
      if (!request.signal.aborted) {
        const code = error instanceof ArchiveError ? error.code : undefined
        setError(code === "session_changed"
          ? "This session changed. Open its latest revision to search again."
          : "Couldn’t search this transcript. Please try again.")
      }
    } finally {
      if (!request.signal.aborted) setBusy(false)
    }
  }
  function submit(event: FormEvent) {
    event.preventDefault()
    void search(query.trim())
  }

  return <>
    <form onSubmit={submit}>
      <input type="search" aria-label="Search text and tool evidence" placeholder="Text or tool evidence"
        maxLength={512} value={query} onChange={event => {
          active.current?.abort()
          setBusy(false)
          setError("")
          setResult(undefined)
          setQuery(event.target.value)
        }} />
      <button className="subtle-button" type="submit" disabled={busy || !query.trim()}>Find</button>
    </form>
    {busy && <p role="status">Searching transcript…</p>}
    {error && <p role="alert">{error}</p>}
    {result?.coverage?.pending && <p>Some messages are still being indexed.</p>}
    {result?.coverage?.incomplete && <p>Some messages or tool details couldn’t be indexed.</p>}
    {result && result.matches.length === 0 && <p>No matches in the indexed text.</p>}
    {!!result?.matches.length && <ul>{result.matches.map(hit => {
      const citation = { passage: hit.read_cursor, revision: transcript.revision }
      const href = sessionHref(session, undefined, citation)
      return <li key={hit.read_cursor}><a href={href} onClick={event => {
        if (!plainClick(event)) return
        event.preventDefault()
        onCitation(citation)
      }}>
        <span>#{hit.index}{hit.kind === "tool" && " · Tool"}</span>
        <span><Match excerpt={hit.excerpt} query={query} /></span>
      </a></li>
    })}</ul>}
    {result?.next_cursor && <button className="subtle-button" disabled={busy} onClick={() => void search(query.trim(), result.next_cursor!)}>More matches</button>}
  </>
}
