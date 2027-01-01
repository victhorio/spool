import { useCallback, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type RefCallback } from "react"
import { flushSync } from "react-dom"
import { artifactHref, type ArtifactPage } from "./artifact"
import { ArtifactContinuation, type Continuation } from "./ArtifactContinuation"
import { compactLabelWidth, continuationWidth, frontTabWidths, railPadding, tabLayout, type TabLayout } from "./artifact-tab-layout"
import { Icon } from "./icons"
import "./artifact-page-tabs.css"

const mouseQuery = "(hover: hover) and (pointer: fine)"
const reducedMotion = "(prefers-reduced-motion: reduce)"

function revealLink(rail: HTMLDivElement, link: HTMLAnchorElement | null) {
  if (!link) return
  const viewport = rail.getBoundingClientRect()
  const label = link.getBoundingClientRect()
  if (label.left < viewport.left || label.right > viewport.right) {
    rail.scrollLeft += (label.left + label.right - viewport.left - viewport.right) / 2
  }
}

export function ArtifactPageTabs({ artifact, pages, currentPage, loading, visiblePage, indexedCount, continuation, openPage, onFocusPage, rememberFocus }: {
  artifact: string
  pages: ArtifactPage[]
  currentPage?: string
  loading: boolean
  visiblePage?: string
  indexedCount: number
  continuation?: Continuation
  openPage: (event: MouseEvent<HTMLAnchorElement>) => void
  onFocusPage: (page?: ArtifactPage) => void
  rememberFocus: RefCallback<HTMLElement>
}) {
  const rail = useRef<HTMLDivElement>(null)
  const deck = useRef<HTMLOListElement>(null)
  const motion = useRef<{ layout: TabLayout; animation?: Animation }>(undefined)
  const lastPointer = useRef<{ x: number; y: number }>(undefined)
  const [layout, setLayout] = useState<TabLayout>()
  const [hover, setHover] = useState<string>()
  const [focus, setFocus] = useState<string>()
  const [edges, setEdges] = useState({ before: false, after: false })
  const hasMore = !!continuation
  const hoverIndex = pages.findIndex(page => page.page_id === hover)
  const focusIndex = pages.findIndex(page => page.page_id === focus)
  const previewIndex = hoverIndex < 0 ? focusIndex : hoverIndex
  const front = previewIndex < 0 ? pages.findIndex(page => page.page_id === currentPage) : previewIndex
  const elastic = layout?.elastic
  const motionFront = elastic ? front : -1
  const hovering = !!elastic && hoverIndex >= 0
  const focusing = !!elastic && focusIndex >= 0

  const measureEdges = useCallback(() => {
    const slot = rail.current!
    const before = slot.scrollLeft > railPadding + 1
    const after = slot.scrollLeft + slot.clientWidth < slot.scrollWidth - railPadding - 1
    setEdges(previous => previous.before === before && previous.after === after ? previous : { before, after })
  }, [])

  useLayoutEffect(() => {
    const slot = rail.current!
    const pane = slot.parentElement!
    const mouse = matchMedia(mouseQuery)
    let active = true
    let labels: number[]
    let previousWidth: number
    function measure() {
      const width = pane.clientWidth
      previousWidth = width
      setLayout(tabLayout(labels, width, hasMore, mouse.matches))
      if (!mouse.matches) setHover(undefined)
    }
    function measureLabels() {
      if (!active) return
      const measured = Array.from(slot.querySelectorAll<HTMLElement>(".artifact-tab-name"), name =>
        Math.ceil(name.getBoundingClientRect().width))
      if (labels?.length === measured.length && measured.every((width, i) => width === labels[i])) return
      labels = measured
      measure()
    }
    measureLabels()
    const observer = new ResizeObserver(() => {
      if (previousWidth !== pane.clientWidth) measure()
    })
    observer.observe(pane)
    mouse.addEventListener("change", measure)
    void document.fonts.ready.then(measureLabels)
    return () => {
      active = false
      observer.disconnect()
      mouse.removeEventListener("change", measure)
    }
  }, [pages, hasMore])

  useLayoutEffect(() => {
    const previous = motion.current
    if (!layout?.widths || layout.widths.length !== pages.length) {
      previous?.animation?.cancel()
      motion.current = undefined
      return
    }
    const list = deck.current!
    const tabs = [...list.children].slice(0, pages.length) as HTMLElement[]
    const from = previous?.layout === layout ? tabs.map(tab => tab.getBoundingClientRect().width) : undefined
    const to = frontTabWidths(layout, motionFront, hovering ? from : undefined)!
    previous?.animation?.cancel()
    for (let i = 0; i < tabs.length; i++) {
      tabs[i]!.style.setProperty("--from-width", `${from?.[i] ?? to[i]}px`)
      tabs[i]!.style.setProperty("--to-width", `${to[i]}px`)
    }
    // One interpolated progress value keeps the edges in sync when a sweep reverses.
    const animation = (!focusing || hovering) && !matchMedia(reducedMotion).matches
      && from?.some((width, i) => Math.abs(width - to[i]!) > .1)
      ? list.animate([{ "--shelf-progress": "0" }, { "--shelf-progress": "1" }], {
        duration: 175, easing: "cubic-bezier(.24,.73,.33,1)",
      }) : undefined
    motion.current = { layout, animation }
  }, [focusing, hovering, layout, motionFront, pages.length])

  useLayoutEffect(() => {
    if (!layout?.scroll || focusIndex < 0) return
    const slot = rail.current!
    revealLink(slot, slot.querySelector("a:focus-visible"))
  }, [focusIndex, layout])

  useLayoutEffect(() => {
    if (!layout?.scroll) return
    const slot = rail.current!
    if (!slot.querySelector("a:focus-visible")) revealLink(slot, slot.querySelector("a[aria-current]"))
    measureEdges()
  }, [currentPage, layout, measureEdges])

  function preview(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== "mouse") return
    const { clientX: x, clientY: y, target } = event
    if (lastPointer.current?.x === x && lastPointer.current.y === y) return
    lastPointer.current = { x, y }
    const page = target instanceof HTMLAnchorElement ? target.dataset.pageId : undefined
    if (page === hover) return
    // Before the next animation frame, take the visible slot as our starting point.
    if (elastic) flushSync(() => setHover(page))
    else setHover(page)
  }

  function scroll(direction: number) {
    const slot = rail.current!
    setHover(undefined)
    slot.scrollBy({ left: direction * Math.max(64, slot.clientWidth * .7),
      behavior: matchMedia(reducedMotion).matches ? "instant" : "smooth" })
  }

  return (
    <nav className="artifact-page-tabs" aria-label="Artifact pages" data-scroll-gutter={layout?.arrows || undefined}
      data-sized={!!layout?.widths || undefined} data-compact={layout?.compact || undefined} data-elastic={!!elastic || undefined}>
      <div className="artifact-tab-rail" ref={rail} onScroll={layout?.scroll ? () => {
        measureEdges()
        if (hover) setHover(undefined)
      } : undefined}
        onPointerMove={preview} onPointerLeave={() => {
          lastPointer.current = undefined
          setHover(undefined)
        }}>
        <ol ref={deck} style={{ width: elastic && elastic.room + railPadding * 2 + (hasMore ? continuationWidth : 0) }}>
          {pages.map((page, index) => {
            const distance = index - previewIndex
            const numbered = index < indexedCount
            return (
              <li key={page.page_id} className="artifact-page-tab"
                data-active={page.page_id === (visiblePage ?? currentPage) || undefined}
                data-numbered={numbered || undefined}
                data-short-title={elastic && elastic.natural[index]! <= compactLabelWidth || undefined}
                data-wave={previewIndex >= 0 && Math.abs(distance) <= 2 ? distance : undefined}>
                <a ref={rememberFocus} href={artifactHref(artifact, page.page_id)}
                  aria-current={page.page_id === currentPage ? "page" : undefined} aria-label={page.title}
                  aria-busy={loading && page.page_id === currentPage || undefined}
                  data-page-id={page.page_id} data-tip={page.title} onClick={openPage}
                  onFocus={event => {
                    onFocusPage(page)
                    if (!event.currentTarget.matches(":focus-visible")) return
                    setHover(undefined)
                    setFocus(page.page_id)
                  }}
                  onBlur={() => {
                    onFocusPage()
                    setFocus(undefined)
                  }}>
                  <span aria-hidden="true" className="artifact-tab-face" />
                  {numbered && <span className="artifact-tab-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>}
                  <span className="artifact-tab-title" data-tip-label><span className="artifact-tab-name">{page.title}</span></span>
                  {loading && page.page_id === currentPage && <span className="artifact-spinner" aria-hidden="true" />}
                </a>
              </li>
            )
          })}
          <li className="artifact-tabs-more" hidden={!hasMore}>
            <ArtifactContinuation continuation={continuation} list={deck} count={indexedCount} compact />
          </li>
        </ol>
      </div>
      {layout?.arrows && (
        <>
          <button ref={rememberFocus} type="button" className="artifact-tab-scroll" data-side="before" aria-label="Scroll to earlier pages"
            aria-disabled={!edges.before} onClick={() => { if (edges.before) scroll(-1) }}><Icon name="chevron" size={16} /></button>
          <button ref={rememberFocus} type="button" className="artifact-tab-scroll" data-side="after" aria-label="Scroll to later pages"
            aria-disabled={!edges.after} onClick={() => { if (edges.after) scroll(1) }}><Icon name="chevron" size={16} /></button>
        </>
      )}
    </nav>
  )
}
