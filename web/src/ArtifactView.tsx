import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react"
import { ArchiveError, read, readText, request, sessionHref } from "./api"
import { artifactHref, type Artifact, type ArtifactPage, type ArtifactSelection } from "./artifact"
import { ArtifactHeader } from "./ArtifactHeader"
import { SanitizedMarkup } from "./messages"
import { useSectionReady } from "./sections"
import { Topbar, type useSidebar } from "./shell"

export type ArtifactDetail = { artifact: Artifact; sharing: boolean; preview: boolean }

type PageRequest = { pageID: string | undefined }
type PageSelection = { request: PageRequest } & ({ page: ArtifactPage } | { error: string })

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const renderLimit = 2 * 1024 * 1024

export function ArtifactView({ selection, sidebar, load, openPage, onType, favorite, favoriteError, onShare }: {
  selection: ArtifactSelection
  sidebar: ReturnType<typeof useSidebar>
  load: (id: string, signal: AbortSignal) => Promise<ArtifactDetail>
  openPage: (event: MouseEvent<HTMLAnchorElement>) => void
  onType: (type?: string) => void
  favorite: (artifact: Artifact) => ReactNode
  favoriteError: boolean
  onShare: () => void
}) {
  const { id, page: pageID } = selection
  const lifetime = useRef<AbortController>(null)
  const visited = useRef(false)
  const typeResolved = useRef(false)
  const [index, setIndex] = useState<{ attempt: number; detail: ArtifactDetail }>()
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const [more, setMore] = useState<"loading" | "failed">()
  const [pageRequest, setPageRequest] = useState<PageRequest>({ pageID })
  const [direct, setDirect] = useState<PageSelection>()
  const [focusedPage, setFocusedPage] = useState<ArtifactPage>()

  function refreshIndex() {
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

  const detail = index?.detail
  const list = detail?.artifact
  const resolvedIndex = index?.attempt === attempt
  const current = direct?.request === pageRequest ? direct : undefined
  const directPage = current && "page" in current ? current.page : undefined
  const selected = pageID ? directPage : resolvedIndex ? list?.pages[0] : undefined
  const pageError = current && "error" in current ? current.error : undefined
  // A newly loaded root index may not include the focused tab. Keep its link
  // until blur, without using it to select the root body or page actions.
  const tabPage = directPage ?? focusedPage
  const pages = useMemo(() => {
    if (!list) return []
    if (!tabPage) return list.pages
    const known = list.pages.find(page => page.page_id === tabPage.page_id)
    if (!known) return [...list.pages, tabPage]
    if (!directPage || known.title === tabPage.title) return list.pages
    return list.pages.map(page => page === known ? tabPage : page)
  }, [list, tabPage, directPage])
  const displayed = !sidebar.mobile || !sidebar.open
  const empty = resolvedIndex && !selected && !pageID
  useSectionReady(displayed && (!!error || !!pageError || empty || !!list?.expired_at))

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    void load(id, controller.signal).then(
      result => { if (!controller.signal.aborted) setIndex({ attempt, detail: result }) },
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
    if (!resolvedIndex || !list?.next_cursor || !signal || more === "loading") return
    setMore("loading")
    try {
      const { artifact } = await read<ArtifactDetail>(`/api${artifactHref(id)}?${new URLSearchParams({ cursor: list.next_cursor })}`, signal)
      if (signal.aborted) return
      setIndex(current => current && ({
        ...current,
        detail: {
          ...current.detail,
          artifact: {
            ...current.detail.artifact,
            pages: [...current.detail.artifact.pages, ...artifact.pages],
            attachments: [...current.detail.artifact.attachments, ...artifact.attachments],
            next_cursor: artifact.next_cursor,
          },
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

  const session = list.session ? sessionHref(list.session) : undefined
  const expired = list.expired_at
  return (
    <article className="artifact" aria-label="Artifact">
      <ArtifactHeader artifact={list} pages={pages} selected={selected} currentPage={pageID ?? selected?.page_id}
        openPage={openPage} onFocusPage={setFocusedPage} sidebar={sidebar}
        awaitingPage={!error && (!resolvedIndex || !!pageID && !selected && !pageError)}
        continuation={list.next_cursor && (!error || resolvedIndex)
          ? { state: resolvedIndex ? more : "loading", load: () => void loadMore() } : undefined}
        favorite={!expired && favorite(list)} favoriteError={favoriteError} sharing={detail?.sharing ?? false} onShare={onShare} />
      {!resolvedIndex ? (
        <PageScroll>{error ? <PageError retry={refreshIndex}>{error}</PageError>
          : <p className="loading-note" role="status">Opening artifact…</p>}</PageScroll>
      ) : expired ? (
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
