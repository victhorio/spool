import {
  useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState,
  type MouseEvent, type ReactNode, type RefObject,
} from "react"
import { sessionHref } from "./api"
import { artifactHref, attachmentHref, type Artifact, type ArtifactPage, type Attachment } from "./artifact"
import { ArtifactShare } from "./ArtifactShare"
import { Icon } from "./icons"
import type { LibraryView } from "./navigation"
import { ReaderSection } from "./sections"
import { plainClick, Topbar, type useSidebar } from "./shell"
import "./artifact-reader.css"

type Panel = "pages" | "attachments" | "actions"
type Mode = "hover" | "pinned"
type Popup = { panel: Panel; mode: Mode }
type Continuation = { state?: "loading" | "failed"; load: () => void }

const updated = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const pageKinds: Record<string, string> = { "text/html": "HTML", "text/markdown": "Markdown", "text/plain": "Plain text" }

export function ArtifactHeader({ artifact, pages, selected, currentPage, awaitingPage, view, sidebar, continuation, favorite, favoriteError, sharing, onShare }: {
  artifact: Artifact
  pages: ArtifactPage[]
  selected?: ArtifactPage
  currentPage?: string
  awaitingPage: boolean
  view: LibraryView
  sidebar: ReturnType<typeof useSidebar>
  continuation?: Continuation
  favorite: ReactNode
  favoriteError: boolean
  sharing: boolean
  onShare: () => void
}) {
  const { route, navigate, target } = useContext(ReaderSection)
  const [popup, setPopup] = useState<Popup>()
  const id = artifact.artifact_id
  const expired = !!artifact.expired_at
  const mobileLibrary = sidebar.mobile && sidebar.open
  const hasPages = !expired && pages.length > 1
  const short = hasPages && pages.length <= 3
  const slot = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLDivElement>(null)
  const pageMenuList = useRef<HTMLUListElement>(null)
  const actions = useRef<HTMLDivElement>(null)
  const movedAction = useRef(false)
  const moveFocus = useRef(false)
  const [fits, setFits] = useState(false)
  const inline = short && fits
  const picker = hasPages && !inline
  const currentTitle = selected?.title ?? pages.find(page => page.page_id === currentPage)?.title
  const secondaryTitle = currentTitle === artifact.title ? undefined : currentTitle

  useLayoutEffect(() => {
    if (!short) return
    const space = slot.current!
    const row = heading.current!
    function measure() {
      const next = row.getBoundingClientRect().width <= space.clientWidth
      if (next === space.hasAttribute("data-inline")) return
      moveFocus.current = space.contains(document.activeElement)
      setFits(next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(space)
    observer.observe(row)
    return () => observer.disconnect()
  }, [short])

  useLayoutEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    const space = slot.current
    const destination = inline
      ? space?.querySelector<HTMLElement>(".artifact-inline-pages a[aria-current]") ??
        space?.querySelector<HTMLElement>(".artifact-inline-pages a")
      : space?.querySelector<HTMLElement>(".artifact-page-trigger")
    destination?.focus()
  }, [inline])

  useLayoutEffect(() => {
    setPopup(undefined)
  }, [route.url.pathname, target, mobileLibrary])
  useLayoutEffect(() => {
    if (!picker) setPopup(current => current?.panel === "pages" ? undefined : current)
  }, [picker])

  const rememberFocus = useCallback((link: HTMLAnchorElement | null) => {
    if (!link) return
    return () => {
      if (document.activeElement === link) movedAction.current = true
    }
  }, [])
  useLayoutEffect(() => {
    if (sidebar.mobile && movedAction.current && document.activeElement === document.body)
      actions.current?.querySelector("button")?.focus()
    movedAction.current = false
  }, [sidebar.mobile])

  function controls(panel: Panel) {
    return {
      mode: popup?.panel === panel ? popup.mode : undefined,
      change: (mode?: Mode) => setPopup(current => {
        if (mode === "hover" && current?.mode === "pinned") return current
        if (!mode) return current?.panel === panel ? undefined : current
        return { panel, mode }
      }),
    }
  }

  function pageLinks(inPopup: boolean, close?: () => void) {
    return pages.map(page => {
      const current = page.page_id === currentPage
      return (
        <li key={page.page_id}>
          <a href={artifactHref(id, page.page_id)} aria-current={current ? "page" : undefined}
            className={inPopup ? "artifact-popup-row" : undefined}
            onClick={event => {
              if (!plainClick(event)) return
              event.preventDefault()
              close?.()
              navigate(event.currentTarget.href, { state: { view } })
            }}>
            <span>{page.title}</span>
            {inPopup && current && <Icon name="check" size={15} />}
          </a>
        </li>
      )
    })
  }

  function openSession(event: MouseEvent<HTMLAnchorElement>) {
    if (!plainClick(event)) return
    event.preventDefault()
    navigate(event.currentTarget.href)
  }

  const metadata = (
    <div className="artifact-metadata">
      <strong>{artifact.title}</strong>
      <span>{selected ? `${pageKinds[selected.type] ?? "Image"} · ` : ""}{artifact.source_label}</span>
      <time dateTime={artifact.updated_at}>Updated {updated.format(Date.parse(artifact.updated_at))}</time>
    </div>
  )
  const secondaryLinks = <>
    {artifact.session && (
      <a ref={sidebar.mobile ? undefined : rememberFocus} className={sidebar.mobile ? "artifact-popup-row" : "icon-button"} href={sessionHref(artifact.session)}
        aria-label="Open session" data-tip={sidebar.mobile ? undefined : "Open session"} onClick={openSession}>
        <Icon name="sessions" />{sidebar.mobile && <span>Open session</span>}
      </a>
    )}
    {selected && (
      <a ref={sidebar.mobile ? undefined : rememberFocus} className={sidebar.mobile ? "artifact-popup-row" : "icon-button"}
        href={`${artifactHref(id, selected.page_id)}/content`} target="_blank" rel="noreferrer"
        aria-label="Open in new tab" data-tip={sidebar.mobile ? undefined : "Open in new tab"}>
        <Icon name="open" />{sidebar.mobile && <span>Open in new tab</span>}
      </a>
    )}
  </>

  return (
    <Topbar section="artifacts" sidebar={sidebar} identity={
      <div className="artifact-identity" ref={slot} data-inline={inline || undefined}>
        <div className="artifact-heading-clip" data-compact={picker || undefined}>
          <div ref={heading} className="artifact-heading" data-measure={short || undefined}>
            <h1 className="artifact-title" title={artifact.title}>{artifact.title}</h1>
            {short && (
              <nav className="artifact-inline-pages" aria-label="Artifact pages" aria-hidden={!inline || undefined} inert={!inline}>
                <ul>{pageLinks(false)}</ul>
              </nav>
            )}
            {!hasPages && secondaryTitle && <span className="artifact-single-page" title={secondaryTitle}>{secondaryTitle}</span>}
          </div>
        </div>
        {picker && (
          <ArtifactDisclosure className="artifact-page-picker" label={`Artifact pages: ${currentTitle ?? artifact.title}`}
            {...controls("pages")} trigger={<>
              <span className="artifact-page-picker-label">
                <span>{artifact.title}</span>
                <strong>{currentTitle ?? "Pages"}</strong>
              </span>
              <Icon name="chevron" size={13} />
            </>}>
            {close => (
              <nav aria-label="Artifact pages">
                <PopupHeading name="Pages" count={continuation ? undefined : pages.length} />
                <div className="artifact-popup-scroll">
                  <ul ref={pageMenuList}>{pageLinks(true, close)}</ul>
                  <LoadMore list={pageMenuList} continuation={continuation} />
                </div>
              </nav>
            )}
          </ArtifactDisclosure>
        )}
      </div>
    }>
      {!expired && <>
        <div className="artifact-actions" ref={actions}>
          <ArtifactDisclosure className="artifact-action-menu" label={sidebar.mobile ? "More actions" : "Artifact details"}
            {...controls("actions")} trigger={<Icon name={sidebar.mobile ? "more" : "info"} size={sidebar.mobile ? 19 : 17} />}>
            {() => (
              <>
                {metadata}
                {sidebar.mobile && (artifact.session || selected) && <div className="artifact-popup-scroll">{secondaryLinks}</div>}
              </>
            )}
          </ArtifactDisclosure>
          {!sidebar.mobile && secondaryLinks}
          {!sidebar.mobile && awaitingPage && <span className="icon-button artifact-action-space" />}
          {favorite}
          {artifact.attachments.length > 0 && (
            <ArtifactDisclosure className="artifact-files" label="Attachments" hover {...controls("attachments")}
              trigger={<Icon name="paperclip" size={20} />}>
            {() => <Attachments artifact={id} files={artifact.attachments} continuation={continuation} />}
            </ArtifactDisclosure>
          )}
          {sharing && (selected
            ? <ArtifactShare key={selected.page_id} artifact={id} page={selected} onChange={onShare} />
            : awaitingPage && <span className="share-control artifact-action-space"><Icon name="share" /><span>Share</span></span>)}
        </div>
        {favoriteError && <p className="artifact-action-error" role="alert">Couldn’t save favorite. Try again.</p>}
      </>}
    </Topbar>
  )
}

function ArtifactDisclosure({ className, label, trigger, children, mode, change, hover }: {
  className: string
  label: string
  trigger: ReactNode
  children: (close: () => void) => ReactNode
  mode?: Mode
  change: (mode?: Mode) => void
  hover?: boolean
}) {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const timer = useRef<number>(undefined)
  const dismissed = useRef(false)

  function cancelHover() {
    window.clearTimeout(timer.current)
    timer.current = undefined
  }

  function preview() {
    if (mode || dismissed.current || timer.current !== undefined) return
    timer.current = window.setTimeout(() => {
      timer.current = undefined
      if (!document.querySelector("dialog[open]")) change("hover")
    }, 100)
  }

  function closeAndFocus() {
    change()
    button.current?.focus()
  }
  const dismiss = useEffectEvent((restore = false) => {
    if (restore) closeAndFocus()
    else change()
  })

  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => {
    if (!mode) return
    const controller = new AbortController()
    function outside(event: Event) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) dismiss()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return
      event.preventDefault()
      dismissed.current = true
      dismiss(!!root.current?.contains(document.activeElement))
    }
    const options = { signal: controller.signal, capture: true }
    document.addEventListener("pointerdown", outside, options)
    document.addEventListener("focusin", outside, options)
    document.addEventListener("keydown", escape, options)
    // A click inside the isolated preview does not bubble to this document.
    window.addEventListener("blur", () => dismiss(), { signal: controller.signal })
    return () => controller.abort()
  }, [mode])

  return (
    <div ref={root} className={`artifact-disclosure ${className}`}
      onPointerEnter={hover ? event => {
        if (event.pointerType !== "mouse") return
        cancelHover()
        dismissed.current = false
        preview()
      } : undefined}
      onPointerLeave={hover ? event => {
        if (event.pointerType !== "mouse") return
        cancelHover()
        dismissed.current = false
        if (mode === "hover") timer.current = window.setTimeout(() => {
          timer.current = undefined
          if (!root.current?.matches(":focus-within")) change()
        }, 220)
      } : undefined}>
      <button className={className === "artifact-page-picker" ? "artifact-page-trigger" : "icon-button"}
        ref={button} aria-label={label} aria-expanded={!!mode} aria-controls={mode ? id : undefined}
        data-tip={!mode && className !== "artifact-page-picker" ? label : undefined}
        onPointerMove={hover ? event => {
          // Returning straight from an iframe may not fire another pointerenter.
          if (event.pointerType === "mouse") preview()
        } : undefined}
        onClick={() => {
          cancelHover()
          dismissed.current = mode === "pinned"
          button.current?.focus()
          change(mode === "pinned" ? undefined : "pinned")
        }}>{trigger}</button>
      {mode && <div id={id} className="artifact-popup">{children(closeAndFocus)}</div>}
    </div>
  )
}

function PopupHeading({ name, count }: { name: string; count?: number }) {
  return <p className="artifact-popup-heading">{name}{count !== undefined && <span>{count}</span>}</p>
}

function LoadMore({ list, continuation }: { list: RefObject<HTMLUListElement | null>; continuation?: Continuation }) {
  const before = useRef<HTMLAnchorElement>(null)
  const hasMore = !!continuation
  useLayoutEffect(() => {
    if (!hasMore && document.activeElement === document.body) before.current?.focus()
  }, [hasMore])
  if (!continuation) return null
  const { state, load } = continuation
  return (
    <div className="artifact-popup-more">
      {state === "failed" && <p role="alert">Couldn’t load more.</p>}
      <button aria-disabled={state === "loading" || undefined} onClick={() => {
        if (state === "loading") return
        before.current = list.current?.lastElementChild?.querySelector("a") ?? null
        load()
      }}>
        {state === "loading" ? "Loading…" : state === "failed" ? "Try again" : "Load more pages and files"}
      </button>
    </div>
  )
}

function displayName(name: string) {
  const dot = name.lastIndexOf(".")
  return dot > 0 && dot < name.length - 1 ? name.slice(0, dot) : name
}

function Attachments({ artifact, files, continuation }: { artifact: string; files: Attachment[]; continuation?: Continuation }) {
  const list = useRef<HTMLUListElement>(null)
  const groups = Map.groupBy(files, file => displayName(file.name))
  return (
    <>
      <PopupHeading name="Attachments" count={continuation ? undefined : files.length} />
      <div className="artifact-popup-scroll">
        <ul ref={list} aria-label="Attachments">
          {files.map(file => {
            const name = displayName(file.name)
            const format = groups.get(name)!.length > 1 ? file.name.slice(name.length + 1) : undefined
            return (
              <li key={file.attachment_id}>
                <a className="artifact-popup-row" href={attachmentHref(artifact, file.attachment_id)}
                  title={file.name} aria-label={file.name}>
                  <AttachmentIcon type={file.type} />
                  <span>{name}</span>
                  {format && <small>{format}</small>}
                  <Icon name="download" size={15} />
                </a>
              </li>
            )
          })}
        </ul>
        <LoadMore list={list} continuation={continuation} />
      </div>
    </>
  )
}

const fileGlyphs = {
  image: "M6.5 18l3.6-4 2.6 2.7 1.9-1.6 2.6 2.9M14.7 12.3h.05",
  video: "m9 11.5 5.8 3.6L9 18.6Z",
  audio: "M7 14v2m3-4v6m3-7.5v9m3-6v3",
  code: "M9.1 12l-2.6 3 2.6 3m5.8-6 2.6 3-2.6 3m-1.6-7.3-2.6 8.6",
  sheet: "M7 11h10v8H7Zm0 4h10m-5-4v8",
  pdf: "M8 18.8c2.4-1.5 3.6-4.7 3.7-7.8.8 3.9 2.5 5 4.4 5-3-.3-6.6.7-8.1 2.8Z",
  archive: "M10 9h3m0 2h-3m0 2h3m-4 2h5v4H9Z",
  text: "M7.5 12.5h9m-9 3.1h9m-9 3h5",
  file: "M8 14h8",
}

function fileKind(type: string): keyof typeof fileGlyphs {
  const mime = type.split(";")[0]!
  if (mime.startsWith("image/")) return "image"
  if (mime.startsWith("video/")) return "video"
  if (mime.startsWith("audio/")) return "audio"
  if (mime === "application/pdf") return "pdf"
  if (/csv|spreadsheet|excel|tab-separated/.test(mime)) return "sheet"
  if (/zip|tar|compressed/.test(mime)) return "archive"
  if (/json|xml|javascript|html|css/.test(mime)) return "code"
  return mime.startsWith("text/") ? "text" : "file"
}

function AttachmentIcon({ type }: { type: string }) {
  const kind = fileKind(type)
  return (
    <svg className="artifact-attachment-icon" data-kind={kind} viewBox="0 0 24 26" aria-hidden="true"
      strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 2.75h8l5.5 5.5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4.75a2 2 0 0 1 2-2Z" />
      <path d={`M14 3v5.25h5.25 ${fileGlyphs[kind]}`} fill="none" />
    </svg>
  )
}
