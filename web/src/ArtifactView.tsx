import { useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { ArchiveError, read, readText, request, sessionHref } from "./api"
import { artifactHref, attachmentHref, type Artifact, type ArtifactPage, type ArtifactSelection } from "./artifact"
import { ArtifactShare } from "./ArtifactShare"
import { Icon } from "./icons"
import { SanitizedMarkup } from "./messages"
import type { LibraryView } from "./navigation"
import { ReaderSection, useSectionReady } from "./sections"
import { plainClick, Topbar, type useSidebar } from "./shell"
import { HeaderInfo } from "./tooltips"

export type ArtifactDetail = { artifact: Artifact; sharing: boolean; preview: boolean }

type PageRequest = { pageID: string | undefined }
type PageSelection = { request: PageRequest } & ({ page: ArtifactPage } | { error: string })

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
  const visited = useRef(false)
  const typeResolved = useRef(false)
  const [detail, setDetail] = useState<ArtifactDetail>()
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [more, setMore] = useState<"loading" | "failed">()
  const [pageRequest, setPageRequest] = useState<PageRequest>({ pageID })
  const [direct, setDirect] = useState<PageSelection>()

  function refreshIndex() {
    setDetail(undefined)
    setError("")
    setMore(undefined)
    setAttempt(current => current + 1)
  }

  if (pageRequest.pageID !== pageID) {
    setPageRequest({ pageID })
    // Back to the root must resolve the current first page before mounting its body.
    if (!pageID) refreshIndex()
  }

  function refreshPage() {
    if (pageID) setPageRequest({ pageID })
    else refreshIndex()
  }

  const list = detail?.artifact
  const current = direct?.request === pageRequest ? direct : undefined
  const directPage = current && "page" in current ? current.page : undefined
  const selected = pageID ? directPage : list?.pages[0]
  const pageError = current && "error" in current ? current.error : undefined
  const displayed = !sidebar.mobile || !sidebar.open
  const empty = !!list && !selected && !pageID
  useSectionReady(displayed && (!!error || !!pageError || empty || !!list?.expired_at))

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

  useEffect(() => {
    if (!pageRequest.pageID) return
    const controller = new AbortController()
    void read<ArtifactPage>(`/api${artifactHref(id, pageRequest.pageID)}`, controller.signal).then(
      page => { if (!controller.signal.aborted) setDirect({ request: pageRequest, page }) },
      (failure: unknown) => {
        if (controller.signal.aborted) return
        setDirect({ request: pageRequest, error: failure instanceof ArchiveError && failure.status === 404
          ? "This page is no longer in the artifact."
          : "Couldn’t load this page." })
      },
    )
    return () => controller.abort()
  }, [id, pageRequest])

  const initialType = selected?.type
  const unavailable = !!error || !!pageError || empty || !!list?.expired_at
  useEffect(() => {
    if (typeResolved.current) return
    if (initialType) {
      typeResolved.current = true
      onType(initialType)
    } else if (unavailable) onType()
  }, [initialType, unavailable, onType])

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
      <PageScroll>{error ? <PageError retry={refreshIndex}>{error}</PageError>
        : <p className="loading-note" role="status">Opening artifact…</p>}</PageScroll>
    </>
  }

  let pages = list.pages
  if (selected && pageID) {
    pages = pages.some(page => page.page_id === selected.page_id)
      ? pages.map(page => page.page_id === selected.page_id ? selected : page)
      : [...pages, selected]
  }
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
                  <li key={file.attachment_id}><a href={attachmentHref(id, file.attachment_id)}>{file.name}</a></li>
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
        <PageBody key={`${selected.page_id}:${selected.revision}`} artifact={id} page={selected}
          previewEnabled={detail.preview} refresh={refreshPage} displayed={displayed} visited={visited} />
      ) : (
        <PageScroll>{pageError ? <PageError retry={refreshPage}>{pageError}</PageError>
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

type PageLoad =
  | { kind: "loading" }
  | { kind: "frame"; url: string; state: "loading" | "unconfirmed" | "ready" }
  | { kind: "ready"; text: string }
  | { kind: "error"; refresh: boolean }

function PageBody({ artifact, page, previewEnabled, displayed, visited, refresh }: {
  artifact: string
  page: ArtifactPage
  previewEnabled: boolean
  displayed: boolean
  visited: RefObject<boolean>
  refresh: () => void
}) {
  const path = artifactHref(artifact, page.page_id)
  const version = `?revision=${page.revision}`
  const raw = `${path}/content${version}`
  const html = page.type === "text/html" && previewEnabled
  const markdown = page.type === "text/markdown"
  const text = page.type === "text/plain" ||
    !previewEnabled && (page.type === "text/html" || page.type === "image/svg+xml")
  const large = (markdown || text) && page.size > renderLimit
  const [load, setLoad] = useState<PageLoad>({ kind: "loading" })
  const [attempt, setAttempt] = useState(0)
  const frame = useRef<HTMLIFrameElement>(null)
  const preview = load.kind === "frame" ? load.url : undefined
  const ready = load.kind === "ready" || load.kind === "frame" && load.state === "ready"
  const settled = large || ready || load.kind === "error" || load.kind === "frame" && load.state === "unconfirmed"
  const shown = useSectionReady(displayed && settled)
  useArtifactVisit(artifact, ready, displayed && shown, visited)

  useEffect(() => {
    if (large || !html && !markdown && !text) return
    const controller = new AbortController()
    const signal = controller.signal
    const response = html
      ? request(`/api${path}/preview${version}`, { signal, method: "POST" })
        .then(async response => ((await response.json()) as { url: string }).url)
      : readText(markdown ? `/api${path}/render${version}` : raw, signal)
    void response.then(
      value => {
        if (signal.aborted) return
        setLoad(html ? { kind: "frame", url: value, state: "loading" } : { kind: "ready", text: value })
      },
      (failure: unknown) => {
        if (!signal.aborted) setLoad({ kind: "error", refresh: failure instanceof ArchiveError && failure.status === 404 })
      },
    )
    return () => controller.abort()
  }, [html, markdown, text, large, path, raw, version, attempt])

  useLayoutEffect(() => {
    const node = frame.current
    if (!preview || !node) return
    const pathname = new URL(preview).pathname
    const finished = () => {
      // A frame's load event also fires on failure, so it can settle navigation but cannot prove a visit.
      setLoad(current => current.kind === "frame" && current.state === "loading"
        ? { ...current, state: "unconfirmed" } : current)
    }
    const loaded = (event: MessageEvent) => {
      if (event.source !== node.contentWindow || event.origin !== "null" || event.data?.path !== pathname) return
      if (event.data.type === "spool-artifact-ready") setLoad({ kind: "frame", url: preview, state: "ready" })
      if (event.data.type === "spool-artifact-error") setLoad({ kind: "error", refresh: event.data.status === 404 })
    }
    node.addEventListener("load", finished)
    window.addEventListener("message", loaded)
    return () => {
      node.removeEventListener("load", finished)
      window.removeEventListener("message", loaded)
    }
  }, [preview])

  if (preview) return <iframe ref={frame} className="artifact-frame" title={page.title} src={preview} />

  let content: ReactNode
  if (load.kind === "error") {
    content = <PageError retry={load.refresh ? refresh : () => {
      setLoad({ kind: "loading" })
      setAttempt(current => current + 1)
    }}>Couldn’t load this page.</PageError>
  } else if (large) {
    content = <p className="loading-note">This page is too large to show here. <a href={raw} target="_blank" rel="noreferrer">Open it in a new tab</a>.</p>
  } else if (text || markdown || html) {
    content = load.kind === "ready"
      ? markdown ? <SanitizedMarkup html={load.text} images /> : <pre className="artifact-text">{load.text}</pre>
      : <p className="loading-note" role="status">Opening page…</p>
  } else {
    content = <img className="artifact-image" src={raw} alt={page.title}
      onLoad={() => setLoad({ kind: "ready", text: "" })} onError={() => setLoad({ kind: "error", refresh: true })} />
  }
  return <PageScroll>{content}</PageScroll>
}

const visitRetryDelays = [250, 1000, 2500]

function useArtifactVisit(id: string, ready: boolean, visible: boolean, visited: RefObject<boolean>) {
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
  }, [id, ready, visited])

  useEffect(() => {
    syncVisibility.current?.()
  }, [visible])
}
