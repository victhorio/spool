import { useCallback, useLayoutEffect, useRef, type RefObject } from "react"
import { Icon } from "./icons"

export type Continuation = { state?: "loading" | "failed"; load: () => void }
export const continuationError = "Couldn’t load more."

export function ArtifactContinuation({ continuation, list, count, compact }: {
  continuation?: Continuation
  list: RefObject<HTMLElement | null>
  count: number
  compact?: boolean
}) {
  const button = useRef<HTMLButtonElement>(null)
  const before = useRef<number>(undefined)
  const removedWithFocus = useRef(false)
  const loading = continuation?.state === "loading"
  const failed = continuation?.state === "failed"
  const available = continuation !== undefined
  const rememberFocus = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return
    button.current = node
    removedWithFocus.current = false
    return () => {
      removedWithFocus.current = document.activeElement === node
      button.current = null
    }
  }, [])

  useLayoutEffect(() => {
    if (loading) return
    const firstNew = before.current
    before.current = undefined
    const ownedFocus = available ? document.activeElement === button.current
      : removedWithFocus.current && document.activeElement === document.body
    removedWithFocus.current = false
    if (!ownedFocus || failed || (available && (firstNew === undefined || count <= firstNew))) return
    const links = list.current?.querySelectorAll<HTMLAnchorElement>("a")
    if (links?.length) links[Math.min(firstNew ?? links.length - 1, links.length - 1)]?.focus()
  }, [available, count, failed, list, loading])

  if (!continuation) return null
  const label = loading ? "Loading…" : failed ? "Try again" : "Load more pages and files"
  return (
    <button type="button" ref={rememberFocus} aria-disabled={loading || undefined}
      aria-label={compact ? label : undefined} data-failed={failed || undefined}
      data-tip={compact ? label : undefined}
      onClick={() => {
        if (loading) return
        before.current = count
        continuation.load()
      }}>
      {compact ? <Icon name={failed ? "recent" : "more"} size={17} /> : label}
    </button>
  )
}
