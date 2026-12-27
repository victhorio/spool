import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { ArchiveError, read, readText, request, sessionHref, type Artifact, type ExpiredArtifact } from "./api"
import { ArtifactShare } from "./ArtifactShare"
import { Markdown } from "./messages"
import { ArchiveIcon, Layout, SpoolMark, plainClick, usePagedList, useSidebar } from "./shell"

const kinds: Record<string, string> = {
  "text/markdown": "Markdown",
  "text/html": "HTML",
  "text/plain": "Text",
}

function kind(type: string): string {
  return kinds[type] ?? "Image"
}

// Larger text is left to "Open raw" rather than parsed on the page.
const renderLimit = 2 * 1024 * 1024

function selectedID(): string | null {
  return /^\/artifacts\/(art_[a-z0-9]{12})$/.exec(window.location.pathname)?.[1] ?? null
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })

const views = { recent: "Recent", favorites: "Favorites", shared: "Shared" } as const
type LibraryView = keyof typeof views
type Favorite = { id: string; favorite: boolean }
type SavedArtifact = Artifact & Favorite & { has_public_link: boolean }
type ArtifactDetail = { artifact: Artifact | ExpiredArtifact; sharing: boolean }
type SavedDetail = { artifact: SavedArtifact | ExpiredArtifact; sharing: boolean }
type ArtifactPage<T> = { artifacts: T[]; next_cursor: string | null }

function documentMetadata({ favorite: _favorite, has_public_link: _shared, ...artifact }: SavedArtifact): Artifact {
  return artifact
}

/** Published artifacts beside the selected one. */
export function Artifacts() {
  const [query, setQuery] = useState("")
  const [view, setView] = useState<LibraryView>("recent")
  const [selection, setSelection] = useState(selectedID)
  const [favorites, setFavorites] = useState<Record<string, { value: boolean; sequence: number }>>({})
  const requests = useRef(0)
  const [saving, setSaving] = useState<Record<string, boolean>>({})
  const [favoriteError, setFavoriteError] = useState<{ from: "list" | "detail"; id: string }>()
  const sidebar = useSidebar(window.innerWidth > 720 || !selectedID())

  const receiveFavorites = useCallback((entries: Favorite[], sequence: number) => {
    setFavorites((current) => {
      const next = { ...current }
      for (const { id, favorite } of entries) {
        if (!next[id] || next[id].sequence < sequence) next[id] = { value: favorite, sequence }
      }
      return next
    })
  }, [])

  const loadPage = useCallback(async (path: string, signal: AbortSignal): Promise<ArtifactPage<Artifact>> => {
    const sequence = ++requests.current
    const page = await read<ArtifactPage<SavedArtifact>>(path, signal)
    if (!signal.aborted) receiveFavorites(page.artifacts, sequence)
    return { ...page, artifacts: page.artifacts.map(documentMetadata) }
  }, [receiveFavorites])

  const loadDetail = useCallback(async (id: string, signal: AbortSignal): Promise<ArtifactDetail> => {
    const sequence = ++requests.current
    const detail = await read<SavedDetail>(`/api/artifacts/${id}`, signal)
    if (!("favorite" in detail.artifact)) return detail
    if (!signal.aborted) receiveFavorites([detail.artifact], sequence)
    return { ...detail, artifact: documentMetadata(detail.artifact) }
  }, [receiveFavorites])

  const list = usePagedList<ArtifactPage<Artifact>, Artifact>({
    path: `/api/artifacts?${new URLSearchParams({ view, limit: "50", ...(query.trim() ? { q: query.trim() } : {}) })}`,
    delay: query.trim() ? 180 : 0,
    load: loadPage,
    items: (page) => page.artifacts,
    key: (artifact) => artifact.id,
    // A cursor carries the query and limit, so it is sent alone.
    next: (cursor) => `/api/artifacts?${new URLSearchParams({ cursor })}`,
  })

  useEffect(() => {
    const onPopState = () => setSelection(selectedID())
    window.addEventListener("popstate", onPopState)
    return () => window.removeEventListener("popstate", onPopState)
  }, [])

  const selected = list.items.find((artifact) => artifact.id === selection)
  const filter = useRef({ view, query, reload: list.reload })
  filter.current = { view, query, reload: list.reload }

  function refreshMembership(artifact: Artifact, changed: "favorites" | "shared") {
    const { view, query, reload } = filter.current
    if (view === changed || (view === "recent" && !query.trim() && artifact.type.startsWith("image/"))) reload()
  }

  async function toggleFavorite(artifact: Artifact, from: "list" | "detail") {
    const { id } = artifact
    setSaving((current) => ({ ...current, [id]: true }))
    setFavoriteError(undefined)
    const favorite = !favorites[id]?.value
    try {
      await request(`/api/artifacts/${id}/favorite`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ favorite }),
      })
      // Reads that started before this write was confirmed can carry the old star.
      receiveFavorites([{ id, favorite }], ++requests.current)
      refreshMembership(artifact, "favorites")
    } catch {
      setFavoriteError({ from, id })
    } finally {
      setSaving((current) => ({ ...current, [id]: false }))
    }
  }

  function star(artifact: Artifact, from: "list" | "detail") {
    const favorite = favorites[artifact.id]?.value ?? false
    return (
      <button
        className="icon-button artifact-star"
        aria-label={`Favorite ${artifact.title}`}
        aria-pressed={favorite}
        aria-disabled={saving[artifact.id] || undefined}
        title={favorite ? "Remove from favorites" : "Add to favorites"}
        onClick={() => {
          if (!saving[artifact.id]) void toggleFavorite(artifact, from)
        }}
      >
        <svg viewBox="0 0 24 24" width="19" height="19" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
          <path d="m12 3 2.75 5.7 6.25.9-4.5 4.45 1.05 6.25L12 17.35 6.45 20.3l1.05-6.25L3 9.6l6.25-.9L12 3Z" />
        </svg>
      </button>
    )
  }

  return (
    <Layout
      section="artifacts"
      sidebar={sidebar}
      label="Artifacts"
      listLabel="Artifact list"
      search={{ label: "Find an artifact", value: query, onChange: setQuery }}
      controls={
        <div className="artifact-filters" role="group" aria-label="Artifact views">
          {(Object.keys(views) as LibraryView[]).map((value) => (
            <button key={value} aria-pressed={value === view} onClick={() => setView(value)}>{views[value]}</button>
          ))}
        </div>
      }
      list={{
        ...list,
        children: <>
          {favoriteError?.from === "list" && <p className="sidebar-note" role="alert">Couldn’t save favorite. Try again.</p>}
          {list.items.map((artifact) => (
            <div className="artifact-entry" key={artifact.id}>
              <a
                className={`session-row artifact-row ${artifact.id === selection ? "selected" : ""}`}
                href={`/artifacts/${artifact.id}`}
                aria-current={artifact.id === selection ? "page" : undefined}
                onClick={(event) => {
                  if (!plainClick(event)) return
                  event.preventDefault()
                  if (artifact.id !== selection) window.history.pushState(null, "", `/artifacts/${artifact.id}`)
                  setSelection(artifact.id)
                  sidebar.chose()
                }}
              >
                <ArchiveIcon section="artifacts" />
                <span className="artifact-row-copy">
                  <span className="session-title">{artifact.title}</span>
                  <span className="artifact-row-meta">{kind(artifact.type)} · {artifact.source_label}</span>
                </span>
              </a>
              {star(artifact, "list")}
            </div>
          ))}
        </>,
      }}
      empty={
        <>
          <p>{query.trim() ? "No matching artifacts." : {
            recent: "No artifacts yet. Agents publish them with Spool’s artifact tools.",
            favorites: "Star an artifact to keep it in Favorites.",
            shared: "Artifacts with public links appear here.",
          }[view]}</p>
          {query.trim() && (
            <button className="text-button" onClick={() => setQuery("")}>
              Clear search
            </button>
          )}
        </>
      }
      footer={
        <span>
          {list.loading
            ? "Loading artifacts…"
            : `${list.items.length.toLocaleString()} ${list.more ? "shown" : list.items.length === 1 ? "artifact" : "artifacts"}`}
        </span>
      }
      title={selected?.title}
    >
      {selection ? (
        <ArtifactView
          key={selection}
          id={selection}
          visible={!sidebar.mobile || !sidebar.open}
          load={loadDetail}
          actions={(artifact, sharing) => (
            <>
              <div className="artifact-actions">
                {star(artifact, "detail")}
                {sharing && <ArtifactShare artifact={artifact} onChange={() => refreshMembership(artifact, "shared")} />}
              </div>
              {favoriteError?.from === "detail" && favoriteError.id === artifact.id &&
                <p className="artifact-action-error" role="alert">Couldn’t save favorite. Try again.</p>}
            </>
          )}
        />
      ) : (
        <div className="empty-state">
          <SpoolMark large />
          <h1>Things worth reading.</h1>
          <p>Plans, reports and charts your agents published.</p>
        </div>
      )}
    </Layout>
  )
}

const visitRetryDelays = [250, 1000, 2500]

function useArtifactVisit(id: string, ready: boolean, visible: boolean) {
  const syncVisibility = useRef<() => void>(undefined)
  const isVisible = useEffectEvent(() => visible && document.visibilityState === "visible")

  useEffect(() => {
    if (!ready || window.top !== window) return
    const controller = new AbortController()
    let timer: number | undefined
    let pending = false
    let retries = 0
    let delay: number | undefined = 0

    function synchronize() {
      if (!isVisible()) {
        window.clearTimeout(timer)
        timer = undefined
      } else if (!controller.signal.aborted && !pending && timer === undefined && delay !== undefined) {
        timer = window.setTimeout(() => {
          timer = undefined
          if (isVisible()) void record()
        }, delay)
      }
    }

    async function record() {
      pending = true
      try {
        await request(`/api/artifacts/${id}/open`, {
          method: "POST",
          keepalive: true,
          signal: controller.signal,
        })
        delay = undefined
      } catch (error) {
        const transient = error instanceof TypeError ||
          error instanceof ArchiveError && (error.status === 429 || error.status >= 500)
        delay = !controller.signal.aborted && transient ? visitRetryDelays[retries++] : undefined
      } finally {
        pending = false
        synchronize()
      }
    }

    syncVisibility.current = synchronize
    document.addEventListener("visibilitychange", synchronize)
    synchronize()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", synchronize)
      syncVisibility.current = undefined
    }
  }, [id, ready])

  useEffect(() => {
    syncVisibility.current?.()
  }, [visible])
}

function ArtifactView({ id, visible, load, actions }: {
  id: string
  visible: boolean
  load: (id: string, signal: AbortSignal) => Promise<ArtifactDetail>
  actions: (artifact: Artifact, sharing: boolean) => React.ReactNode
}) {
  const [detail, setDetail] = useState<ArtifactDetail>()
  const [text, setText] = useState<string>()
  const [preview, setPreview] = useState<string>()
  const [previewError, setPreviewError] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const [mediaLoaded, setMediaLoaded] = useState(false)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const content = `/artifacts/${id}/content`

  useEffect(() => {
    const controller = new AbortController()
    setDetail(undefined)
    setText(undefined)
    setPreview(undefined)
    setPreviewError(false)
    setMediaLoaded(false)
    setError("")
    void (async () => {
      const detail = await load(id, controller.signal)
      const { artifact } = detail
      if (!artifact.expired_at && (artifact.type === "text/markdown" || artifact.type === "text/plain") && artifact.size <= renderLimit) {
        const body = await readText(content, controller.signal)
        if (!controller.signal.aborted) setText(body)
      }
      if (!controller.signal.aborted) setDetail(detail)
      if (!artifact.expired_at && artifact.type === "text/html") {
        try {
          const response = await request(`/api/artifacts/${id}/preview`, { method: "POST", signal: controller.signal })
          const { url } = await response.json() as { url: string }
          if (!controller.signal.aborted) setPreview(url)
        } catch {
          if (!controller.signal.aborted) setPreviewError(true)
        }
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted)
        setError(
          error instanceof ArchiveError && error.status === 404
            ? "This artifact is no longer in the archive."
            : "Couldn’t load the archive. Please try again.",
        )
    })
    return () => controller.abort()
  }, [id, content, attempt, load])

  useLayoutEffect(() => {
    if (!preview) return
    const path = new URL(preview).pathname
    const loaded = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow && event.origin === "null" &&
          event.data?.type === "spool-artifact-ready" && event.data?.path === path) setMediaLoaded(true)
    }
    window.addEventListener("message", loaded)
    return () => window.removeEventListener("message", loaded)
  }, [preview])

  const type = detail?.artifact.type
  const ready = !!detail && detail.artifact.expired_at === undefined &&
    (type === "text/markdown" || type === "text/plain" || mediaLoaded)
  useArtifactVisit(id, ready, visible)

  if (error) {
    return (
      <div className="conversation">
        <div className="error-state" role="alert">
          <p>{error}</p>
          <button className="subtle-button" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </button>
        </div>
      </div>
    )
  }
  if (!detail) {
    return (
      <div className="conversation">
        <p className="loading-note" role="status">
          Opening artifact…
        </p>
      </div>
    )
  }
  const { artifact, sharing } = detail
  const expired = artifact.expired_at
  const html = !expired && artifact.type === "text/html"
  return (
    <div className={`conversation-scroll ${html ? "artifact-page-scroll" : ""}`}>
      <article className={`conversation artifact ${html ? "artifact-wide" : ""}`} aria-label="Artifact">
        <div className="conversation-heading">
          <div className="artifact-heading">
            <p className="conversation-project">{kind(artifact.type)}</p>
            {artifact.expired_at === undefined && actions(artifact, sharing)}
          </div>
          <h1>{artifact.title}</h1>
          <div className="conversation-meta">
            <span>{artifact.source_label}</span>
            <span aria-hidden="true">·</span>
            {expired ? (
              <span>Created <time dateTime={artifact.created_at}>{dateTime.format(Date.parse(artifact.created_at))}</time></span>
            ) : (
              <time dateTime={artifact.updated_at}>{dateTime.format(Date.parse(artifact.updated_at))}</time>
            )}
            {artifact.session && (
              <>
                <span aria-hidden="true">·</span>
                <a href={sessionHref(artifact.session)}>
                  Open session
                </a>
              </>
            )}
            {!expired && (
              <>
                <span aria-hidden="true">·</span>
                <a href={content} target="_blank" rel="noreferrer">Open raw</a>
              </>
            )}
          </div>
        </div>
        {expired ? (
          <div className="artifact-expired">
            <h2>This artifact expired.</h2>
            <p>Its content was removed on <time dateTime={expired}>{dateTime.format(Date.parse(expired))}</time>.</p>
          </div>
        ) : text === undefined && (artifact.type === "text/markdown" || artifact.type === "text/plain") ? (
          <p className="loading-note">
            This artifact is too large to show here. <a href={content} target="_blank" rel="noreferrer">Open it raw</a>.
          </p>
        ) : html && previewError ? (
          <div className="error-state" role="alert">
            <p>Couldn’t load the preview.</p>
            <button type="button" onClick={() => setAttempt(attempt + 1)}>Retry</button>
          </div>
        ) : html && preview ? (
          <iframe
            ref={frame}
            className="artifact-frame"
            title={artifact.title}
            src={preview}
          />
        ) : html ? (
          <p className="loading-note" role="status">Opening preview…</p>
        ) : artifact.type === "text/markdown" ? (
          <Markdown text={text ?? ""} artifact />
        ) : artifact.type === "text/plain" ? (
          <pre className="artifact-text">{text}</pre>
        ) : (
          <img className="artifact-image" src={content} alt={artifact.title} onLoad={() => setMediaLoaded(true)} />
        )}
      </article>
    </div>
  )
}
