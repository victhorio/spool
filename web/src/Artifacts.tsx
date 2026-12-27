import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { ArchiveError, read, readText, request, sessionHref, type Artifact, type ExpiredArtifact } from "./api"
import { ArtifactShare } from "./ArtifactShare"
import { Markdown } from "./messages"
import { Layout, Topbar, plainClick, usePagedList, useSidebar } from "./shell"
import { Icon, fileIcon } from "./icons"
import { HeaderInfo } from "./tooltips"
import { libraryURL, type LibraryView } from "./navigation"
import { ReaderSection, useSectionReady, type ReaderRoute } from "./sections"

const kinds = { html: "HTML", markdown: "Markdown", text: "Plain text", image: "Images" }

function kind(type: string): string {
  const key = fileIcon(type)
  return key === "image" ? "Image" : kinds[key]
}

// Larger text can still be opened in a new tab.
const renderLimit = 2 * 1024 * 1024

function selectedID(pathname: string): string | null {
  return /^\/artifacts\/(art_[a-z0-9]{12})$/.exec(pathname)?.[1] ?? null
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const lastFavorite = "spool.lastFavorite"

function currentView({ url, state }: ReaderRoute, id: string | null): LibraryView {
  if (url.pathname === "/" || url.pathname === "/index.html") return "favorites"
  const view = id ? state?.view : url.searchParams.get("view")
  return view === "shared" || view === "favorites" ? view : "recent"
}

type Favorite = { id: string; favorite: boolean }
type SavedArtifact = Artifact & Favorite & { has_public_link: boolean }
type ArtifactDetail = { artifact: SavedArtifact | ExpiredArtifact; sharing: boolean }
type ArtifactPage<T> = { artifacts: T[]; next_cursor: string | null }

/** Writes and read ordering belong to the reader because a write can outlive the library pane. */
export function useArtifactLibrary() {
  const [favorites, setFavorites] = useState<Record<string, { value: boolean; sequence: number }>>({})
  const requests = useRef(0)
  const [saving, setSaving] = useState<Record<string, boolean>>({})
  const [favoriteError, setFavoriteError] = useState<{ from: "list" | "detail"; id: string }>()
  const [membership, setMembership] = useState({ favorites: 0, shared: 0, recent: 0 })

  const invalidate = useCallback((artifact: Artifact, view: "favorites" | "shared") => {
    setMembership(current => ({
      ...current,
      [view]: current[view] + 1,
      recent: current.recent + (artifact.type.startsWith("image/") ? 1 : 0),
    }))
  }, [])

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
    return page
  }, [receiveFavorites])

  const loadDetail = useCallback(async (id: string, signal: AbortSignal): Promise<ArtifactDetail> => {
    const sequence = ++requests.current
    const detail = await read<ArtifactDetail>(`/api/artifacts/${id}`, signal)
    if (!signal.aborted && "favorite" in detail.artifact) receiveFavorites([detail.artifact], sequence)
    return detail
  }, [receiveFavorites])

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
      invalidate(artifact, "favorites")
    } catch {
      setFavoriteError({ from, id })
    } finally {
      setSaving((current) => ({ ...current, [id]: false }))
    }
  }

  return { favorites, saving, favoriteError, loadPage, loadDetail, membership, invalidate, toggleFavorite }
}

/** Published artifacts beside the selected one. */
export function Artifacts({ library }: { library: ReturnType<typeof useArtifactLibrary> }) {
  const { route, target, navigate } = useContext(ReaderSection)
  const { favorites, saving, favoriteError, loadPage, loadDetail, membership, invalidate, toggleFavorite } = library
  const [query, setQuery] = useState("")
  const [contentType, setContentType] = useState("")
  const id = selectedID(route.url.pathname)
  const view = currentView(route, id)
  const selection = id ?? route.state?.preview ?? null
  const sidebar = useSidebar(!id, id)
  const filtered = !!(query.trim() || contentType)
  const params = new URLSearchParams({ view, limit: "50" })
  if (query.trim()) params.set("q", query.trim())
  if (contentType) params.set("kind", contentType)
  const list = usePagedList<ArtifactPage<Artifact>, Artifact>({
    path: `/api/artifacts?${params}`,
    delay: query.trim() ? 180 : 0,
    load: loadPage,
    revision: view === "recent" && filtered ? 0 : membership[view],
    items: (page) => page.artifacts,
    key: (artifact) => artifact.id,
    // A cursor carries the filters and limit, so it is sent alone.
    next: (cursor) => `/api/artifacts?${new URLSearchParams({ cursor })}`,
  })

  const firstFavorite = list.items[0]?.id
  useEffect(() => {
    if (selection || sidebar.mobile || view !== "favorites" || filtered || list.pending ||
        !firstFavorite || target !== "artifacts") return
    let previous: string | null = null
    try { previous = localStorage.getItem(lastFavorite) } catch { /* Storage is optional. */ }
    const controller = new AbortController()
    const { signal } = controller
    function open(preview: string) {
      if (signal.aborted || location.href !== route.url.href || history.state?.preview) return
      navigate(route.url.href, { state: { preview }, replace: true })
    }
    if (!previous || !/^art_[a-z0-9]{12}$/.test(previous)) open(firstFavorite)
    else if (list.items.some(item => item.id === previous)) open(previous)
    else void loadDetail(previous, signal).then(({ artifact }) => {
      open("favorite" in artifact && artifact.favorite ? artifact.id : firstFavorite)
    }).catch((error: unknown) => {
      // Keep the saved choice on a temporary failure so the reader can retry.
      open(error instanceof ArchiveError && error.status === 404 ? firstFavorite : previous)
    })
    return () => controller.abort()
  }, [selection, sidebar.mobile, view, filtered, list.pending, list.items, firstFavorite, loadDetail, route, navigate, target])

  function changeView(next: LibraryView) {
    if (id) navigate(route.url.href, { state: { view: next }, replace: true })
    else if (view !== next) navigate(libraryURL[next], { state: { preview: selection } })
    sidebar.show()
  }

  function star(artifact: Artifact, from: "list" | "detail") {
    const favorite = favorites[artifact.id]?.value ?? false
    return (
      <button
        className="icon-button artifact-star"
        aria-label={`Favorite ${artifact.title}`}
        aria-pressed={favorite}
        aria-disabled={saving[artifact.id] || undefined}
        data-tip={favorite ? "Remove from favorites" : "Add to favorites"}
        onClick={() => {
          if (!saving[artifact.id]) void toggleFavorite(artifact, from)
        }}
      >
        <Icon name="favorites" />
      </button>
    )
  }

  return (
    <Layout
      section="artifacts"
      sidebar={sidebar}
      library={{ view, change: changeView }}
      search={{ label: "Find an artifact", value: query, onChange: setQuery }}
      filter={{
        label: "Filter by content type",
        options: [["", "All types"], ...Object.entries(kinds)],
        value: contentType,
        onChange: setContentType,
      }}
      list={{
        ...list,
        children: <>
          {favoriteError?.from === "list" && <p className="sidebar-note" role="alert">Couldn’t save favorite. Try again.</p>}
          {list.items.map((artifact, index) => (
            <div className="artifact-entry" data-view={view} key={artifact.id}>
              <a
                className={`session-row artifact-row ${artifact.id === selection ? "selected" : ""}`}
                href={`/artifacts/${artifact.id}`}
                data-tip={`${artifact.title}\n${kind(artifact.type)} · ${artifact.source_label}`}
                aria-current={artifact.id === selection ? "page" : undefined}
                onClick={(event) => {
                  if (!plainClick(event)) return
                  event.preventDefault()
                  navigate(event.currentTarget.href, { state: { view } })
                  sidebar.chose()
                }}
              >
                <span className="file-icon" aria-label={kind(artifact.type)} role="img"
                  data-digit={index < 10 ? (index + 1) % 10 : undefined}>
                  <Icon name={fileIcon(artifact.type)} />
                </span>
                <span className="session-title">{artifact.title}</span>
              </a>
              {star(artifact, "list")}
            </div>
          ))}
        </>,
      }}
      empty={
        <>
          <p>{filtered ? "No matching artifacts." : {
            recent: "No artifacts yet. Agents publish them with Spool’s artifact tools.",
            favorites: "Star an artifact to keep it in Favorites.",
            shared: "Artifacts with public links appear here.",
          }[view]}</p>
          {filtered && (
            <button className="text-button" onClick={() => { setQuery(""); setContentType("") }}>
              Clear filters
            </button>
          )}
        </>
      }
    >
      {selection && (
        <ArtifactView
          key={selection}
          id={selection}
          favorite={!!favorites[selection]?.value}
          sidebar={sidebar}
          load={loadDetail}
          actions={(artifact, sharing) => (
            <>
              <div className="artifact-actions">
                {artifact.session && (
                    <a className="icon-button" href={sessionHref(artifact.session)} aria-label="Open session" data-tip="Open session"
                      onClick={event => {
                        if (!plainClick(event)) return
                        event.preventDefault()
                        navigate(event.currentTarget.href)
                      }}>
                    <Icon name="sessions" />
                  </a>
                )}
                {star(artifact, "detail")}
                <a className="icon-button" href={`/artifacts/${artifact.id}/content`} target="_blank" rel="noreferrer"
                  aria-label="Open in new tab" data-tip="Open in new tab"><Icon name="open" size={18} /></a>
                {sharing && <ArtifactShare artifact={artifact} onChange={() => invalidate(artifact, "shared")} />}
              </div>
              {favoriteError?.from === "detail" && favoriteError.id === artifact.id &&
                <p className="artifact-action-error" role="alert">Couldn’t save favorite. Try again.</p>}
            </>
          )}
        />
      )}
    </Layout>
  )
}

const visitRetryDelays = [250, 1000, 2500]

function useArtifactVisit(id: string, ready: boolean, visible: boolean, favorite: boolean) {
  const syncVisibility = useRef<() => void>(undefined)
  const isVisible = useEffectEvent(() => visible && document.visibilityState === "visible")
  const remember = useEffectEvent(() => {
    if (favorite && isVisible()) {
      try { localStorage.setItem(lastFavorite, id) } catch { /* Storage is optional. */ }
    }
  })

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

    function onVisibility() {
      remember()
      synchronize()
    }
    syncVisibility.current = onVisibility
    document.addEventListener("visibilitychange", onVisibility)
    onVisibility()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibility)
      syncVisibility.current = undefined
    }
  }, [id, ready])

  useEffect(() => {
    syncVisibility.current?.()
  }, [visible, favorite])
}

function ArtifactView({ id, favorite, sidebar, load, actions }: {
  id: string
  favorite: boolean
  sidebar: ReturnType<typeof useSidebar>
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
  const shown = useSectionReady((!sidebar.mobile || !sidebar.open) &&
    (ready || !!error || previewError || !!detail?.artifact.expired_at))
  const visible = shown && (!sidebar.mobile || !sidebar.open)
  useArtifactVisit(id, ready, visible, favorite)

  if (!detail) {
    return (
      <>
        <Topbar section="artifacts" sidebar={sidebar} />
        <div className="conversation">
          {error ? (
            <div className="error-state" role="alert">
              <p>{error}</p>
              <button className="subtle-button" onClick={() => setAttempt((value) => value + 1)}>
                Try again
              </button>
            </div>
          ) : <p className="loading-note" role="status">Opening artifact…</p>}
        </div>
      </>
    )
  }
  const { artifact, sharing } = detail
  const expired = artifact.expired_at
  const html = !expired && artifact.type === "text/html"
  return (
    <article className="artifact" aria-label="Artifact">
      <Topbar section="artifacts" sidebar={sidebar} title={artifact.title}>
        {artifact.expired_at === undefined && <>
          <HeaderInfo label="Artifact details">
            <strong>{artifact.title}</strong>
            <span>{kind(artifact.type)} · {artifact.source_label}</span>
            <time dateTime={artifact.updated_at}>Updated {dateTime.format(Date.parse(artifact.updated_at))}</time>
          </HeaderInfo>
          {actions(artifact, sharing)}
        </>}
      </Topbar>
      {html && preview ? (
        <iframe ref={frame} className="artifact-frame" title={artifact.title} src={preview} />
      ) : (
        <div className="conversation-scroll">
          <div className="conversation">
            {html ? (
              previewError ? (
                <div className="error-state" role="alert">
                  <p>Couldn’t load the preview.</p>
                  <button className="subtle-button" onClick={() => setAttempt(value => value + 1)}>Try again</button>
                </div>
              ) : <p className="loading-note" role="status">Opening preview…</p>
            ) : expired ? (
              <div className="artifact-expired">
                <div className="conversation-meta">
                  <span>{kind(artifact.type)}</span> · <span>{artifact.source_label}</span> ·
                  <span>Created {dateTime.format(Date.parse(artifact.created_at))}</span>
                  {artifact.session && <a href={sessionHref(artifact.session)}>Open session</a>}
                </div>
                <h2>This artifact expired.</h2>
                <p>Its content was removed on <time dateTime={expired}>{dateTime.format(Date.parse(expired))}</time>.</p>
              </div>
            ) : text === undefined && (artifact.type === "text/markdown" || artifact.type === "text/plain") ? (
              <p className="loading-note">
                This artifact is too large to show here. <a href={content} target="_blank" rel="noreferrer">Open it in a new tab</a>.
              </p>
            ) : artifact.type === "text/markdown" ? (
              <Markdown text={text ?? ""} artifact />
            ) : artifact.type === "text/plain" ? (
              <pre className="artifact-text">{text}</pre>
            ) : (
              <img className="artifact-image" src={content} alt={artifact.title} onLoad={() => setMediaLoaded(true)} />
            )}
          </div>
        </div>
      )}
    </article>
  )
}
