import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react"
import { flushSync } from "react-dom"
import { artifactHref, type ArtifactPage } from "./artifact"
import { Icon } from "./icons"
import { plainClick } from "./shell"
import "./artifact-page-tabs.css"

export type Continuation = { state?: "loading" | "failed"; load: () => void }
type Shelf = { natural: number[]; lanes: number[]; room: number; borrow: number; mouse: boolean; gutter: number; usable: number }
type ShelfMotion = { from: number[]; to: number[]; animation?: Animation; shelf: Shelf }

const side = 12
const moreWidth = 47
const minSlot = 28
const scrollGutters = 48
const mouseQuery = "(hover: hover) and (pointer: fine)"
const reducedMotion = "(prefers-reduced-motion: reduce)"

function shelfLayout(intrinsic: number[], viewport: number, more: boolean, mouse: boolean): Shelf {
  const width = viewport - side * 2 - (more ? moreWidth : 0)
  const full = intrinsic.reduce((sum, width) => sum + width, 0)
  const minimum = Math.min(full, mouse ? minSlot * (intrinsic.length - 1) + 190 : full)
  const gutter = minimum > width ? scrollGutters : 0
  const usable = viewport - gutter
  const available = width - gutter
  const natural = intrinsic.map(width => Math.min(width, Math.max(44, usable)))
  const total = natural.reduce((sum, width) => sum + width, 0)
  if (!mouse || total <= available) {
    return { natural, lanes: natural, room: total, borrow: 0, mouse, gutter, usable }
  }
  const reveal = Math.min(310, Math.max(146, usable - 100))
  const room = gutter ? Math.min(total, Math.max(available, minSlot * (natural.length - 1) + reveal)) : available
  // Cap the longest lanes first, so short titles keep their natural width.
  let remaining = room
  let count = natural.length
  for (const width of natural.toSorted((a, b) => a - b)) {
    if (width >= remaining / count) break
    remaining -= width
    count--
  }
  const lanes = natural.map(width => Math.min(width, remaining / count))
  const spare = room - minSlot * natural.length
  const borrow = lanes.reduce((most, width, i) =>
    Math.max(most, (natural[i]! - width) / Math.max(1, spare - (width - minSlot))), 0)
  return { natural, lanes, room, borrow: Math.min(.94, borrow), mouse, gutter, usable }
}

function spreadShelf({ natural, lanes, room, borrow, usable }: Shelf, front: number, hover: boolean) {
  const width = lanes[front]
  if (!width || borrow === 0) return lanes
  const spare = room - minSlot * lanes.length
  const available = spare - (width - minSlot)
  // Using the same borrowing fraction for every preview lets the new foreground
  // folder expand around its previous slot, including during a reversal.
  const preferred = Math.min(natural[front]!, usable)
  const fraction = hover ? borrow : Math.max(0, Math.min(borrow, (preferred - width) / Math.max(1, available)))
  return lanes.map((lane, i) => i === front ? lane + available * fraction : lane - (lane - minSlot) * fraction)
}

function revealLink(rail: HTMLDivElement, link: HTMLAnchorElement | null) {
  if (!link) return
  const viewport = rail.getBoundingClientRect()
  const label = link.getBoundingClientRect()
  if (label.left < viewport.left || label.right > viewport.right) {
    rail.scrollLeft += (label.left + label.right - viewport.left - viewport.right) / 2
  }
}

export function ArtifactPageTabs({ artifact, pages, currentPage, continuation, navigate }: {
  artifact: string
  pages: ArtifactPage[]
  currentPage?: string
  continuation?: Continuation
  navigate: (url: string) => void
}) {
  const rail = useRef<HTMLDivElement>(null)
  const deck = useRef<HTMLOListElement>(null)
  const motion = useRef<ShelfMotion>(undefined)
  const current = useRef<HTMLAnchorElement>(null)
  const continuationButton = useRef<HTMLButtonElement>(null)
  const pending = useRef<{ previous: Set<string>; hadFocusOnRemoval?: boolean }>(undefined)
  const lastPointer = useRef<{ x: number; y: number }>(undefined)
  const [shelf, setShelf] = useState<Shelf>()
  const [hover, setHover] = useState<string>()
  const [focus, setFocus] = useState<string>()
  const hasMore = !!continuation
  const moreLabel = continuation?.state === "loading" ? "Loading…" :
    continuation?.state === "failed" ? "Try again" : "Load more pages and files"
  const currentIndex = pages.findIndex(page => page.page_id === currentPage)
  const hoverIndex = pages.findIndex(page => page.page_id === hover)
  const focusIndex = pages.findIndex(page => page.page_id === focus)
  const front = hoverIndex >= 0 ? hoverIndex : focusIndex >= 0 ? focusIndex : currentIndex
  const previewing = hoverIndex >= 0 || focusIndex >= 0
  const widths = useMemo(() => shelf && spreadShelf(shelf, front, hoverIndex >= 0), [shelf, front, hoverIndex])
  const [edges, setEdges] = useState<{ before: boolean; after: boolean }>({ before: false, after: false })

  const measureEdges = useCallback(() => {
    const slot = rail.current!
    const before = slot.scrollLeft > side + 1
    const after = slot.scrollLeft + slot.clientWidth < slot.scrollWidth - side - 1
    setEdges(previous => previous.before === before && previous.after === after ? previous : { before, after })
  }, [])

  useLayoutEffect(() => {
    const list = deck.current!
    if (!widths || !shelf || widths.length !== pages.length) return
    const previous = motion.current
    const progress = previous?.animation?.pending ? 0 : previous?.animation?.effect?.getComputedTiming().progress ?? 1
    let from = previous?.shelf === shelf ? previous.to.map((width, i) =>
      previous.from[i]! + (width - previous.from[i]!) * progress) : widths
    if (hoverIndex >= 0 && from !== widths && lastPointer.current) {
      const slot = rail.current!
      const x = lastPointer.current.x - slot.getBoundingClientRect().left + slot.scrollLeft
      const left = from.reduce((edge, width, i) => i < hoverIndex ? edge + width : edge, side)
      // At a moving seam the browser can deliver the hit from the previous frame.
      if (x < left + .5 || x >= left + from[hoverIndex]! - .5) from = widths
    }
    previous?.animation?.cancel()
    for (let i = 0; i < widths.length; i++) {
      const tab = list.children[i] as HTMLElement
      tab.style.setProperty("--from-width", `${from[i]}px`)
      tab.style.setProperty("--to-width", `${widths[i]}px`)
    }
    // One progress value keeps every moving edge in sync, even when a sweep reverses mid-flight.
    const animation = (focusIndex < 0 || hoverIndex >= 0) && !matchMedia(reducedMotion).matches
      && from.some((width, i) => Math.abs(width - widths[i]!) > .1)
      ? list.animate([{ "--shelf-progress": "0" }, { "--shelf-progress": "1" }], {
        duration: 175, easing: "cubic-bezier(.24,.73,.33,1)",
      }) : undefined
    motion.current = { from, to: widths, animation, shelf }
  }, [focusIndex, hoverIndex, pages.length, shelf, widths])

  useLayoutEffect(() => {
    const slot = rail.current!
    const pane = slot.parentElement!
    const mouse = matchMedia(mouseQuery)
    let active = true
    function measure() {
      if (!active) return
      const width = pane.clientWidth
      const padding = mouse.matches ? 36 : 22
      const natural = Array.from(slot.querySelectorAll<HTMLElement>(".artifact-tab-name"), name =>
        Math.min(Math.max(67, Math.ceil(name.getBoundingClientRect().width) + padding + 1),
          Math.min(420, Math.max(67, width - side * 2))))
      const next = shelfLayout(natural, width, hasMore, mouse.matches)
      setShelf(previous => previous?.room === next.room && previous.mouse === next.mouse && previous.usable === next.usable
        && previous.natural.length === next.natural.length && previous.natural.every((w, i) => w === next.natural[i])
        ? previous : next)
      measureEdges()
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    mouse.addEventListener("change", measure)
    void document.fonts.ready.then(measure)
    return () => {
      active = false
      observer.disconnect()
      mouse.removeEventListener("change", measure)
    }
  }, [pages, hasMore, measureEdges])

  useLayoutEffect(() => {
    const slot = rail.current!
    const focused = slot.querySelector<HTMLAnchorElement>("a:focus-visible")
    revealLink(slot, focused ?? current.current)
    measureEdges()
  }, [currentIndex, currentPage, focusIndex, shelf, measureEdges])

  const rememberContinuation = useCallback((button: HTMLButtonElement | null) => {
    continuationButton.current = button
    if (!button) return
    return () => {
      continuationButton.current = null
      if (pending.current && document.activeElement === button) pending.current.hadFocusOnRemoval = true
    }
  }, [])

  useLayoutEffect(() => {
    const loading = pending.current
    if (!loading || continuation?.state === "loading") return
    pending.current = undefined
    if (continuation?.state === "failed" ||
      !loading.hadFocusOnRemoval && document.activeElement !== continuationButton.current) return
    const next = pages.findIndex(page => !loading.previous.has(page.page_id))
    const target = next >= 0 ? next : !hasMore ? pages.length - 1 : -1
    if (target >= 0) rail.current?.querySelectorAll("a")[target]?.focus()
  }, [continuation?.state, hasMore, pages])

  function preview(event: PointerEvent<HTMLDivElement>) {
    if (!shelf?.mouse || event.pointerType !== "mouse") return
    const { clientX: x, clientY: y, target } = event
    if (lastPointer.current?.x === x && lastPointer.current.y === y) return
    lastPointer.current = { x, y }
    const link = target instanceof Element ? target.closest<HTMLAnchorElement>("a[data-page-id]") : null
    const page = link?.dataset.pageId
    // Commit a new target before the previous animation can move its link away.
    if (page !== hover) flushSync(() => setHover(page))
  }

  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (!plainClick(event)) return
    event.preventDefault()
    navigate(event.currentTarget.href)
  }

  function scroll(direction: number) {
    const slot = rail.current!
    setHover(undefined)
    slot.scrollBy({ left: direction * Math.max(64, slot.clientWidth * .7),
      behavior: matchMedia(reducedMotion).matches ? "instant" : "smooth" })
  }

  return (
    <nav className="artifact-page-tabs" aria-label="Artifact pages" data-scroll-gutter={shelf?.gutter || undefined}>
      <div className="artifact-tab-rail" ref={rail} onScroll={measureEdges}
        onPointerMove={preview} onPointerLeave={() => {
          lastPointer.current = undefined
          setHover(undefined)
        }}>
        <ol ref={deck} data-measured={!!widths || undefined}
          style={{ width: shelf && shelf.room + side * 2 + (hasMore ? moreWidth : 0) }}>
          {pages.map((page, index) => {
            const distance = index - front
            return (
              <li key={page.page_id} className="artifact-page-tab"
                data-wave={front >= 0 && previewing && Math.abs(distance) <= 2 ? distance : undefined}>
                <a ref={index === currentIndex ? current : undefined} href={artifactHref(artifact, page.page_id)}
                  aria-current={index === currentIndex ? "page" : undefined} aria-label={page.title}
                  data-page-id={page.page_id} data-tip={page.title} onClick={open}
                  onFocus={event => {
                    if (!event.currentTarget.matches(":focus-visible")) return
                    setHover(undefined)
                    setFocus(page.page_id)
                  }}
                  onBlur={() => setFocus(undefined)}>
                  <span aria-hidden="true" className="artifact-tab-face" />
                  <span className="artifact-tab-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                  <span className="artifact-tab-title" data-tip-label><span className="artifact-tab-name">{page.title}</span></span>
                </a>
              </li>
            )
          })}
          {continuation && (
            <li className="artifact-tabs-more">
              {continuation.state === "failed" && <span role="alert" className="artifact-tabs-error">Couldn’t load more.</span>}
              <button ref={rememberContinuation} aria-disabled={continuation.state === "loading" || undefined}
                aria-label={moreLabel} data-tip={moreLabel} onClick={() => {
                  if (continuation.state === "loading") return
                  pending.current = { previous: new Set(pages.map(page => page.page_id)) }
                  continuation.load()
                }}>
                <Icon name={continuation.state === "failed" ? "recent" : "more"} size={17} />
              </button>
            </li>
          )}
        </ol>
      </div>
      {!!shelf?.gutter && (
        <>
          <button type="button" className="artifact-tab-scroll" data-side="before" aria-label="Scroll to earlier pages"
            aria-disabled={!edges.before} onClick={() => { if (edges.before) scroll(-1) }}><Icon name="chevron" size={16} /></button>
          <button type="button" className="artifact-tab-scroll" data-side="after" aria-label="Scroll to later pages"
            aria-disabled={!edges.after} onClick={() => { if (edges.after) scroll(1) }}><Icon name="chevron" size={16} /></button>
        </>
      )}
    </nav>
  )
}
