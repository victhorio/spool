import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Icon } from "./icons"

/** One tooltip for all controls, outside the sidebar's scrolling and clipping. */
export function Tooltips() {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const tip = ref.current!
    let timer: number | undefined
    function hide() {
      clearTimeout(timer)
      tip.hidden = true
    }
    function show(event: PointerEvent | FocusEvent) {
      if ("pointerType" in event && event.pointerType !== "mouse") return
      const anchor = event.target instanceof Element && event.target.closest<HTMLElement>("[data-tip]")
      if (!anchor || (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget))) return
      if (event.type === "focusin" && !anchor.matches(":focus-visible")) return
      const label = anchor.querySelector<HTMLElement>("[data-tip-label]") ??
        (anchor.classList.contains("topbar-title") ? anchor : null)
      hide()
      timer = window.setTimeout(() => {
        if (!anchor.isConnected || !anchor.dataset.tip) return
        if (label && label.scrollWidth <= label.clientWidth) return
        const box = anchor.getBoundingClientRect()
        tip.textContent = anchor.dataset.tip
        const shortcut = anchor.getAttribute("aria-keyshortcuts")
        if (shortcut) {
          const key = document.createElement("kbd")
          key.textContent = shortcut
          tip.append(key)
        }
        tip.hidden = false
        const left = box.left + (box.width - tip.offsetWidth) / 2
        const top = box.bottom + 6 + tip.offsetHeight <= innerHeight - 8
          ? box.bottom + 6 : box.top - tip.offsetHeight - 6
        tip.style.left = `${Math.max(8, Math.min(left, innerWidth - tip.offsetWidth - 8))}px`
        tip.style.top = `${Math.max(8, top)}px`
      }, anchor.classList.contains("session-row") ? 280 : label && label !== anchor ? 220 : 125)
    }
    function leave(event: PointerEvent) {
      const anchor = event.target instanceof Element && event.target.closest("[data-tip]")
      if (anchor && !(event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget))) hide()
    }
    const controller = new AbortController()
    const options = { signal: controller.signal, capture: true }
    document.addEventListener("pointerover", show, options)
    document.addEventListener("pointerout", leave, options)
    document.addEventListener("focusin", show, options)
    for (const name of ["focusout", "pointerdown", "scroll", "keydown", "resize", "blur"])
      window.addEventListener(name, hide, options)
    return () => { controller.abort(); hide() }
  }, [])
  return <div ref={ref} className="tip" hidden role="tooltip" />
}

export function HeaderInfo({ label, children, interactive }: {
  label: string; children: ReactNode; interactive?: boolean
}) {
  const [open, setOpen] = useState<"preview" | "pinned">()
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  return (
    <div className="header-info"
      onPointerEnter={event => { if (event.pointerType === "mouse") setOpen(current => current ?? "preview") }}
      onPointerLeave={event => {
        if (open === "preview" && !event.currentTarget.matches(":focus-within")) setOpen(undefined)
      }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(undefined) }}
      onKeyDown={event => {
        if (event.key === "Escape") {
          button.current?.focus()
          setOpen(undefined)
        }
      }}>
      <button ref={button} className="icon-button" aria-label={label} aria-expanded={!!open}
        aria-controls={open ? id : undefined} aria-describedby={open && !interactive ? id : undefined}
        onClick={() => setOpen(open === "pinned" ? undefined : "pinned")}>
        <Icon name="info" />
      </button>
      {open && (
        <div className="info-panel" role={interactive ? "group" : "tooltip"} aria-label={label} id={id}>
          {children}
        </div>
      )}
    </div>
  )
}
