import { createContext, useContext, useLayoutEffect } from "react"
import type { LibraryView } from "./navigation"

export type Section = "artifacts" | "sessions"
type RouteState = { preview?: string | null; view?: LibraryView }
export type ReaderRoute = { url: URL; state: RouteState | null }
export type Navigate = (href: string, options?: { state?: RouteState; replace?: boolean }) => void

export function currentSection(url: Location | URL): Section {
  return url.pathname.startsWith("/sessions/") ||
    (url.pathname === "/" && new URLSearchParams(url.search).get("section") === "sessions")
    ? "sessions" : "artifacts"
}

export const ReaderSection = createContext<{
  target: Section
  visible: boolean
  route: ReaderRoute
  navigate: Navigate
  reveal?: () => void
}>(null!)

/** Swap sections once the destination can paint its first document or empty state. */
export function useSectionReady(ready: boolean) {
  const { reveal, visible } = useContext(ReaderSection)
  useLayoutEffect(() => {
    if (ready) reveal?.()
  }, [ready, reveal])
  return visible
}
