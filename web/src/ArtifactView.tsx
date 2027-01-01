import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { ArchiveError, read, readText, request, sessionHref } from "./api"
import { artifactHref, type Artifact, type ArtifactPage, type ArtifactSelection } from "./artifact"
import { ArtifactHeader } from "./ArtifactHeader"
import { pageKey, usePageBodies, type PageResult } from "./artifact-page-cache"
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
    if (!pageID) refreshIndex()
  }

  function refreshPage() {
    if (pageID) setPageRequest({ pageID })
    else refreshIndex()
  }

  const detail = index?.detail
  const list = detail?.artifact
  const resolvedIndex = index?.attempt === attempt
  const current = pageRequest.pageID === pageID && direct?.request === pageRequest ? direct : undefined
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
  const unavailable = empty || list?.expired_at ? "artifact" : error || pageError ? "page" : undefined
  const target = pageID ?? list?.pages[0]?.page_id
  const bodies = usePageBodies(target, selected, unavailable)
  const shown = useSectionReady(displayed && bodies.status !== "loading" && bodies.status !== "checking")
  useArtifactVisit(id, displayed && shown && bodies.status === "ready")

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
      <ArtifactHeader artifact={list} pages={pages} currentPage={target}
        visible={bodies.visible} status={bodies.status}
        openPage={openPage} onFocusPage={setFocusedPage} sidebar={sidebar}
        continuation={list.next_cursor && (!error || resolvedIndex)
          ? { state: resolvedIndex ? more : "loading", load: () => void loadMore() } : undefined}
        favorite={!expired && favorite(list)} favoriteError={favoriteError} sharing={detail?.sharing ?? false} onShare={onShare} />
      {error ? (
        <PageScroll><PageError retry={refreshIndex}>{error}</PageError></PageScroll>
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
      ) : pageError || bodies.status === "error" ? (
        <PageScroll><PageError retry={refreshPage}>{pageError ?? "Couldn’t load this page."}</PageError></PageScroll>
      ) : empty ? (
        <PageScroll><p className="loading-note">This artifact has no pages.</p></PageScroll>
      ) : null}
      {bodies.pages.map(page => (
        <div key={pageKey(page)} className="artifact-body" inert={page !== bodies.visible}
          hidden={page !== bodies.visible && page !== selected}>
          <PageBody artifact={id} page={page} previewEnabled={detail.preview} onSettled={bodies.settle} />
        </div>
      ))}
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
  | { kind: "frame"; url: string; expiresAt: number; state: "loading" | "unconfirmed" | "ready" }
  | { kind: "ready"; text: string }
  | { kind: "error" }

const PageBody = memo(function PageBody({ artifact, page, previewEnabled, onSettled }: {
  artifact: string
  page: ArtifactPage
  previewEnabled: boolean
  onSettled: (entry: PageResult) => void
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
  const frame = useRef<HTMLIFrameElement>(null)
  const preview = load.kind === "frame" ? load.url : undefined
  const outcome = large ? "large" : load.kind === "frame" ? load.state : load.kind
  const expiresAt = load.kind === "frame" ? load.expiresAt : undefined
  useLayoutEffect(() => {
    if (outcome !== "loading") onSettled({ page, outcome, expiresAt })
  }, [page, outcome, expiresAt, onSettled])

  useEffect(() => {
    if (large || !html && !markdown && !text) return
    const controller = new AbortController()
    const signal = controller.signal
    async function loadBody(): Promise<PageLoad> {
      if (!html) return { kind: "ready", text: await readText(markdown ? `/api${path}/render${version}` : raw, signal) }
      const start = Date.now()
      const response = await request(`/api${path}/preview${version}`, { signal, method: "POST" })
      const { url, expires_in = 0 } = await response.json() as { url: string; expires_in?: number }
      return { kind: "frame", url, expiresAt: start + expires_in * 1000, state: "loading" }
    }
    void loadBody().then(
      body => { if (!signal.aborted) setLoad(body) },
      () => { if (!signal.aborted) setLoad({ kind: "error" }) },
    )
    return () => controller.abort()
  }, [html, markdown, text, large, path, raw, version])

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
      if (event.data.type === "spool-artifact-ready") setLoad(current => current.kind === "frame" ? { ...current, state: "ready" } : current)
      if (event.data.type === "spool-artifact-error") setLoad({ kind: "error" })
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
  if (load.kind === "error") return null
  if (large) {
    content = <p className="loading-note">This page is too large to show here. <a href={raw} target="_blank" rel="noreferrer">Open it in a new tab</a>.</p>
  } else if (text || markdown || html) {
    content = load.kind === "ready"
      ? markdown ? <SanitizedMarkup html={load.text} images /> : <pre className="artifact-text">{load.text}</pre>
      : null
  } else {
    content = <img className="artifact-image" src={raw} alt={page.title}
      onLoad={() => setLoad({ kind: "ready", text: "" })} onError={() => setLoad({ kind: "error" })} />
  }
  return <PageScroll>{content}</PageScroll>
})

const visitRetryDelays = [250, 1000, 2500]

function useArtifactVisit(id: string, visible: boolean) {
  const syncVisibility = useRef<() => void>(undefined)
  const isVisible = useEffectEvent(() => visible && document.visibilityState === "visible")

  useEffect(() => {
    if (window.top !== window) return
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
  }, [id])

  useEffect(() => {
    syncVisibility.current?.()
  }, [visible])
}
