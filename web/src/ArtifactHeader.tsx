import {
  useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState,
  type MouseEvent, type ReactNode, type RefObject,
} from "react"
import { sessionHref } from "./api"
import { artifactHref, attachmentHref, type Artifact, type ArtifactPage, type Attachment } from "./artifact"
import { ArtifactContinuation, continuationError, type Continuation } from "./ArtifactContinuation"
import type { PageStatus } from "./artifact-page-cache"
import { ArtifactPageTabs } from "./ArtifactPageTabs"
import { ArtifactShare } from "./ArtifactShare"
import { Icon } from "./icons"
import { ReaderSection } from "./sections"
import { plainClick, Topbar, type useSidebar } from "./shell"
import "./artifact-reader.css"

type Panel = "attachments" | "actions"
type Mode = "hover" | "pinned"
type Popup = { panel: Panel; mode: Mode }

const updated = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const pageKinds: Record<string, string> = { "text/html": "HTML", "text/markdown": "Markdown", "text/plain": "Plain text" }

export function ArtifactHeader({ artifact, pages, visible, currentPage, status, openPage, onFocusPage, sidebar, continuation, favorite, favoriteError, sharing, onShare }: {
  artifact: Artifact
  pages: ArtifactPage[]
  visible?: ArtifactPage
  currentPage?: string
  status: PageStatus
  openPage: (event: MouseEvent<HTMLAnchorElement>) => void
  onFocusPage: (page?: ArtifactPage) => void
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
  const loading = status === "loading"
  const awaitingPage = loading || status === "checking"
  const selected = status === "ready" || status === "large" || status === "unconfirmed" ? visible : undefined
  const mobileLibrary = sidebar.mobile && sidebar.open
  const hasPages = !expired && pages.length > 1
  const identity = useRef<HTMLDivElement>(null)
  const actions = useRef<HTMLDivElement>(null)
  const details = useRef<HTMLButtonElement>(null)
  const collapsedAction = useRef<string>(undefined)
  const currentTitle = selected?.title ?? pages.find(page => page.page_id === currentPage)?.title
  const secondaryTitle = currentTitle === artifact.title ? undefined : currentTitle

  useLayoutEffect(() => {
    const active = document.activeElement
    if (active && actions.current?.contains(active) && active.closest(".artifact-popup")) {
      active.closest(".artifact-disclosure")?.querySelector("button")?.focus()
    }
    setPopup(undefined)
  }, [route.url.pathname, target, mobileLibrary])

  const rememberFocus = useCallback((control: HTMLElement | null) => {
    if (!control) return
    return () => {
      if (!control.contains(document.activeElement)) return
      const action = control.dataset.artifactAction
      const wasInline = control.parentElement === actions.current
      // A resize can remove a scroll arrow in the strip's own commit.
      queueMicrotask(() => {
        if (!identity.current || document.activeElement !== document.body) return
        const secondary = action === "session" || action === "open"
        const inline = secondary && actions.current?.querySelector<HTMLElement>(`:scope > [data-artifact-action="${action}"]`)
        if (inline) {
          inline.focus()
          return
        }
        if (secondary && wasInline && actions.current?.dataset.mobile) collapsedAction.current = action
        const tab = !action && (identity.current.querySelector<HTMLElement>("a[aria-current]") ?? identity.current.querySelector("a"))
        const fallback = tab || details.current || identity.current.querySelector("h1")
        fallback?.focus()
      })
    }
  }, [])
  useLayoutEffect(() => {
    if (sidebar.mobile || document.activeElement !== details.current || !collapsedAction.current) return
    const action = collapsedAction.current
    collapsedAction.current = undefined
    actions.current?.querySelector<HTMLElement>(`:scope > [data-artifact-action="${action}"]`)?.focus()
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

  function openSession(event: MouseEvent<HTMLAnchorElement>) {
    if (!plainClick(event)) return
    event.preventDefault()
    navigate(event.currentTarget.href)
  }

  const metadata = (
    <div className="artifact-metadata">
      <strong>{artifact.title}</strong>
      {secondaryTitle && <span className="artifact-metadata-page">{secondaryTitle}</span>}
      <span>{selected ? `${pageKinds[selected.type] ?? "Image"} · ` : ""}{artifact.source_label}</span>
      <time dateTime={artifact.updated_at}>Updated {updated.format(Date.parse(artifact.updated_at))}</time>
    </div>
  )
  const secondaryLinks = <>
    {artifact.session && (
      <a ref={rememberFocus} data-artifact-action="session" className={sidebar.mobile ? "artifact-popup-row" : "icon-button"} href={sessionHref(artifact.session)}
        aria-label="Open session" data-tip={sidebar.mobile ? undefined : "Open session"} onClick={openSession}>
        <Icon name="sessions" />{sidebar.mobile && <span>Open session</span>}
      </a>
    )}
    {selected && (
      <a ref={rememberFocus} data-artifact-action="open" className={sidebar.mobile ? "artifact-popup-row" : "icon-button"}
        href={`${artifactHref(id, selected.page_id)}/content`} target="_blank" rel="noreferrer"
        aria-label="Open in new tab" data-tip={sidebar.mobile ? undefined : "Open in new tab"}>
        <Icon name="open" />{sidebar.mobile && <span>Open in new tab</span>}
      </a>
    )}
  </>

  return (
    <Topbar section="artifacts" sidebar={sidebar} identity={
      <div ref={identity} className="artifact-identity" data-page-tabs={hasPages || undefined}>
        <h1 className="artifact-title" title={artifact.title} tabIndex={-1}>{artifact.title}</h1>
        {hasPages
          ? <ArtifactPageTabs artifact={id} pages={pages} currentPage={currentPage} continuation={continuation}
              loading={loading} visiblePage={visible?.page_id}
              indexedCount={artifact.pages.length} rememberFocus={rememberFocus} openPage={openPage} onFocusPage={onFocusPage} />
          : secondaryTitle && <span className="artifact-single-page" title={secondaryTitle}>{secondaryTitle}</span>}
        {loading && (!hasPages || !pages.some(page => page.page_id === currentPage)) &&
          <span className="artifact-spinner" role="status" aria-label="Loading page" />}
      </div>
    }>
      {!expired && <>
        <div className="artifact-actions" ref={actions} data-mobile={sidebar.mobile || undefined}>
          <ArtifactDisclosure className="artifact-action-menu" label={sidebar.mobile ? "More actions" : "Artifact details"}
            triggerRef={details} onTriggerBlur={() => { collapsedAction.current = undefined }}
            {...controls("actions")} trigger={<Icon name={sidebar.mobile ? "more" : "info"} size={sidebar.mobile ? 19 : 17} />}>
            <>
              {metadata}
              {sidebar.mobile && (artifact.session || selected) && <div className="artifact-popup-scroll">{secondaryLinks}</div>}
            </>
          </ArtifactDisclosure>
          {!sidebar.mobile && secondaryLinks}
          {!sidebar.mobile && awaitingPage && <span className="icon-button artifact-action-space" aria-hidden="true"><Icon name="open" /></span>}
          {favorite}
          {artifact.attachments.length > 0 && (
            <ArtifactDisclosure className="artifact-files" label="Attachments" hover {...controls("attachments")}
              trigger={<Icon name="paperclip" size={20} />}>
              <Attachments artifact={id} files={artifact.attachments} continuation={continuation} />
            </ArtifactDisclosure>
          )}
          {sharing && (selected
            ? <ArtifactShare key={selected.page_id} artifact={id} page={selected} onChange={onShare} rememberFocus={rememberFocus} />
            : awaitingPage && <span className="share-control artifact-action-space" aria-hidden="true"><Icon name="share" /><span>Share</span></span>)}
        </div>
        {continuation?.state === "failed" && <p className="artifact-action-error artifact-continuation-alert"
          data-in-popup={popup?.panel === "attachments" || undefined} role="alert">{continuationError}</p>}
        {favoriteError && <p className="artifact-action-error" role="alert">Couldn’t save favorite. Try again.</p>}
      </>}
    </Topbar>
  )
}

function ArtifactDisclosure({ className, label, trigger, children, mode, change, hover, triggerRef, onTriggerBlur }: {
  className: string
  label: string
  trigger: ReactNode
  children: ReactNode
  mode?: Mode
  change: (mode?: Mode) => void
  hover?: boolean
  triggerRef?: RefObject<HTMLButtonElement | null>
  onTriggerBlur?: () => void
}) {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const ownButton = useRef<HTMLButtonElement>(null)
  const button = triggerRef ?? ownButton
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
      <button className="icon-button"
        ref={button} aria-label={label} aria-expanded={!!mode} aria-controls={mode ? id : undefined}
        onBlur={onTriggerBlur}
        data-tip={!mode ? label : undefined}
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
      {mode && <div id={id} className="artifact-popup">{children}</div>}
    </div>
  )
}

function PopupHeading({ name, count }: { name: string; count?: number }) {
  return <p className="artifact-popup-heading">{name}{count !== undefined && <span>{count}</span>}</p>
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
        <div className="artifact-popup-more" hidden={!continuation}>
          {continuation?.state === "failed" && <p aria-hidden="true">{continuationError}</p>}
          <ArtifactContinuation continuation={continuation} list={list} count={files.length} />
        </div>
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
