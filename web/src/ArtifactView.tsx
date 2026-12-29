import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { ArchiveError, read, readText, request, sessionHref } from "./api"
import { artifactHref, attachmentHref, type Artifact, type ArtifactPage, type ArtifactSelection } from "./artifact"
import { ArtifactShare } from "./ArtifactShare"
import { Icon } from "./icons"
import { SanitizedMarkup } from "./messages"
import type { LibraryView } from "./navigation"
import { ReaderSection, useSectionReady } from "./sections"
import { plainClick, Topbar, type useSidebar } from "./shell"
import { HeaderInfo } from "./tooltips"

export type ArtifactDetail = { artifact: Artifact; sharing: boolean }

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const pageKinds: Record<string, string> = { "text/html": "HTML", "text/markdown": "Markdown", "text/plain": "Plain text" }
const renderLimit = 2 * 1024 * 1024

export function ArtifactView({ selection, view, sidebar, load, onType, favorite, favoriteError, onShare }: {
  selection: ArtifactSelection
  view: LibraryView
  sidebar: ReturnType<typeof useSidebar>
  load: (id: string, signal: AbortSignal) => Promise<ArtifactDetail>
  onType: (type?: string) => void
  favorite: (artifact: Artifact) => ReactNode
  favoriteError: boolean
  onShare: () => void
}) {
  const { id, page: pageID } = selection
  const { navigate } = useContext(ReaderSection)
  const lifetime = useRef<AbortController>(null)
  const [detail, setDetail] = useState<ArtifactDetail>()
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [more, setMore] = useState<"loading" | "failed">()
  const [direct, setDirect] = useState<{ id: string; page?: ArtifactPage; error?: string }>()
  const [readyPage, setReadyPage] = useState<string>()
  const list = detail?.artifact
  const listed = pageID ? list?.pages.find(page => page.page_id === pageID) : list?.pages[0]
  const selected = listed ?? (direct?.id === pageID ? direct?.page : undefined)
  const pageError = !listed && direct?.id === pageID ? direct?.error : undefined
  const pageKey = selected && `${selected.page_id}:${selected.revision}`
  const displayed = (!sidebar.mobile || !sidebar.open)
  const ready = !!pageKey && readyPage === pageKey
  const shown = useSectionReady(displayed && (ready || !!error || !!pageError || !!list && !selected && !pageID || !!list?.expired_at))
  useArtifactVisit(id, ready, displayed && shown)

  function retry() {
    setDetail(undefined)
    setDirect(undefined)
    setReadyPage(undefined)
    setError("")
    setMore(undefined)
    setAttempt(current => current + 1)
  }

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void load(id, controller.signal).then(
      result => { if (!controller.signal.aborted) setDetail(result) },
      (failure: unknown) => {
        if (controller.signal.aborted) return
        setError(failure instanceof ArchiveError && failure.status === 404
          ? "This artifact is no longer in the archive."
          : "Couldn’t load the archive. Please try again.")
      },
    )
    return () => controller.abort()
  }, [id, load, attempt])

  const needsPage = !!list && !list.expired_at && !!pageID && !listed
  useEffect(() => {
    if (!needsPage || !pageID) return
    const controller = new AbortController()
    void read<ArtifactPage>(`/api${artifactHref(id, pageID)}`, controller.signal).then(
      page => { if (!controller.signal.aborted) setDirect({ id: pageID, page }) },
      (failure: unknown) => {
        if (controller.signal.aborted) return
        setDirect({ id: pageID, error: failure instanceof ArchiveError && failure.status === 404
          ? "This page is no longer in the artifact."
          : "Couldn’t load this page." })
      },
    )
    return () => controller.abort()
  }, [id, pageID, needsPage, attempt])

  const initialType = selected?.type ?? (error || pageError || list && !needsPage ? "" : undefined)
  useEffect(() => {
    if (initialType !== undefined) onType(initialType || undefined)
  }, [initialType, onType])

  async function loadMore() {
    const signal = lifetime.current?.signal
    if (!list?.next_cursor || !signal || more === "loading") return
    setMore("loading")
    try {
      const { artifact } = await read<ArtifactDetail>(`/api${artifactHref(id)}?${new URLSearchParams({ cursor: list.next_cursor })}`, signal)
      if (signal.aborted) return
      setDetail(current => current && ({
        ...current,
        artifact: {
          ...current.artifact,
          pages: [...current.artifact.pages, ...artifact.pages],
          attachments: [...current.artifact.attachments, ...artifact.attachments],
          next_cursor: artifact.next_cursor,
        },
      }))
      setMore(undefined)
    } catch {
      if (!signal.aborted) setMore("failed")
    }
  }

  if (!list) {
    return <>
      <Topbar section="artifacts" sidebar={sidebar} />
      <PageScroll>{error ? <PageError retry={retry}>{error}</PageError>
        : <p className="loading-note" role="status">Opening artifact…</p>}</PageScroll>
    </>
  }

  const pages = selected && !listed ? [...list.pages, selected] : list.pages
  const session = list.session ? sessionHref(list.session) : undefined
  const expired = list.expired_at
  return (
    <article className="artifact" aria-label="Artifact">
      <Topbar section="artifacts" sidebar={sidebar} title={list.title}>
        {!expired && <>
          <HeaderInfo label="Artifact details">
            <strong>{list.title}</strong>
            <span>{selected ? `${pageKinds[selected.type] ?? "Image"} · ` : ""}{list.source_label}</span>
            <time dateTime={list.updated_at}>Updated {dateTime.format(Date.parse(list.updated_at))}</time>
          </HeaderInfo>
          <div className="artifact-actions">
            {session && (
              <a className="icon-button" href={session} aria-label="Open session" data-tip="Open session"
                onClick={event => {
                  if (!plainClick(event)) return
                  event.preventDefault()
                  navigate(event.currentTarget.href)
                }}>
                <Icon name="sessions" />
              </a>
            )}
            {favorite(list)}
            {selected && (
              <>
                <a className="icon-button" href={`${artifactHref(id, selected.page_id)}/content`}
                  target="_blank" rel="noreferrer" aria-label="Open in new tab" data-tip="Open in new tab">
                  <Icon name="open" size={18} />
                </a>
                {detail?.sharing && <ArtifactShare key={selected.page_id} artifact={id} page={selected} onChange={onShare} />}
              </>
            )}
          </div>
          {favoriteError && <p className="artifact-action-error" role="alert">Couldn’t save favorite. Try again.</p>}
        </>}
      </Topbar>
      {pages.length > 1 ? (
        <nav className="artifact-pages" aria-label="Artifact pages">
          {pages.map(page => (
            <a key={page.page_id} href={artifactHref(id, page.page_id)}
              aria-current={page.page_id === selected?.page_id ? "page" : undefined}
              onClick={event => {
                if (!plainClick(event)) return
                event.preventDefault()
                navigate(event.currentTarget.href, { state: { view } })
              }}>{page.title}</a>
          ))}
        </nav>
      ) : selected && selected.title !== list.title && <h2 className="artifact-page-title">{selected.title}</h2>}
      {(list.attachments.length > 0 || list.next_cursor) && (
        <div className="artifact-index-actions">
          {list.attachments.length > 0 && (
            <details>
              <summary>Attachments</summary>
              <ul>
                {list.attachments.map(file => (
                  <li key={file.attachment_id}><a href={attachmentHref(id, file.attachment_id)} download>{file.name}</a></li>
                ))}
              </ul>
            </details>
          )}
          {list.next_cursor && <button className="text-button" disabled={more === "loading"} onClick={() => void loadMore()}>
            {more === "loading" ? "Loading…" : "Load more pages and attachments"}
          </button>}
          {more === "failed" && <p role="alert">Couldn’t load more. Try again.</p>}
        </div>
      )}
      {expired ? (
        <PageScroll>
          <div className="artifact-expired">
            <div className="conversation-meta">
              <span>{list.source_label}</span> ·
              <span>Created {dateTime.format(Date.parse(list.created_at))}</span>
              {session && <a href={session}>Open session</a>}
            </div>
            <h2>This artifact expired.</h2>
            <p>Its content was removed on <time dateTime={expired}>{dateTime.format(Date.parse(expired))}</time>.</p>
          </div>
        </PageScroll>
      ) : selected ? (
        <PageBody key={pageKey} artifact={id} page={selected} retry={retry}
          onReady={() => setReadyPage(pageKey)} />
      ) : (
        <PageScroll>{pageError ? <PageError retry={retry}>{pageError}</PageError>
          : pageID ? <p className="loading-note" role="status">Opening page…</p>
            : <p className="loading-note">This artifact has no pages.</p>}</PageScroll>
      )}
    </article>
  )
}

function PageScroll({ children }: { children: ReactNode }) {
  return <div className="conversation-scroll"><div className="conversation">{children}</div></div>
}

function PageError({ children, retry }: { children: ReactNode; retry: () => void }) {
  return (
    <div className="error-state" role="alert">
      <p>{children}</p>
      <button className="subtle-button" onClick={retry}>Try again</button>
    </div>
  )
}

function PageBody({ artifact, page, onReady, retry }: {
  artifact: string
  page: ArtifactPage
  onReady: () => void
  retry: () => void
}) {
  const path = artifactHref(artifact, page.page_id)
  const raw = `${path}/content`
  const version = `?revision=${page.revision}`
  const html = page.type === "text/html"
  const markdown = page.type === "text/markdown"
  const text = page.type === "text/plain"
  const large = (markdown || text) && page.size > renderLimit
  const [body, setBody] = useState<string>()
  const [error, setError] = useState(false)
  const frame = useRef<HTMLIFrameElement>(null)
  const ready = useEffectEvent(onReady)

  useEffect(() => {
    if (large) {
      ready()
      return
    }
    if (!html && !markdown && !text) return
    const controller = new AbortController()
    const signal = controller.signal
    const response = html
      ? request(`/api${path}/preview${version}`, { signal, method: "POST" })
        .then(async response => ((await response.json()) as { url: string }).url)
      : readText(markdown ? `/api${path}/render${version}` : raw + version, signal)
    void response.then(
      value => {
        if (signal.aborted) return
        setBody(value)
        if (!html) ready()
      },
      () => { if (!signal.aborted) setError(true) },
    )
    return () => controller.abort()
  }, [html, markdown, text, large, path, raw, version])

  useLayoutEffect(() => {
    if (!html || !body) return
    const pathname = new URL(body).pathname
    const loaded = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow && event.origin === "null" &&
          event.data?.type === "spool-artifact-ready" && event.data?.path === pathname) ready()
    }
    window.addEventListener("message", loaded)
    return () => window.removeEventListener("message", loaded)
  }, [html, body])

  if (!error && html && body) return <iframe ref={frame} className="artifact-frame" title={page.title} src={body} />

  return (
    <PageScroll>
      {error ? <PageError retry={retry}>Couldn’t load this page.</PageError>
        : large ? <p className="loading-note">This page is too large to show here. <a href={raw} target="_blank" rel="noreferrer">Open it in a new tab</a>.</p>
          : html || (markdown || text) && body === undefined ? <p className="loading-note" role="status">Opening page…</p>
            : markdown ? <SanitizedMarkup html={body!} images />
              : text ? <pre className="artifact-text">{body}</pre>
                : <img className="artifact-image" src={raw + version} alt={page.title}
                  onLoad={onReady} onError={() => setError(true)} />}
    </PageScroll>
  )
}

const visitRetryDelays = [250, 1000, 2500]

function useArtifactVisit(id: string, ready: boolean, visible: boolean) {
  const visited = useRef(false)
  const syncVisibility = useRef<() => void>(undefined)
  const isVisible = useEffectEvent(() => visible && document.visibilityState === "visible")

  useEffect(() => {
    if (!ready || visited.current || window.top !== window) return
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
        await request(`/api${artifactHref(id)}/open`, {
          method: "POST",
          keepalive: true,
          signal: controller.signal,
        })
        visited.current = true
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
