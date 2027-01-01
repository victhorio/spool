import { useCallback, useEffect, useState } from "react"
import type { ArtifactPage } from "./artifact"

export type PageResult = {
  page: ArtifactPage
  outcome: "ready" | "unconfirmed" | "large" | "error"
  expiresAt?: number
}
export type PageStatus = PageResult["outcome"] | "loading" | "checking" | "unavailable"
type Cache = { entries: PageResult[]; front?: string }

export function pageKey(page: ArtifactPage) {
  return `${page.page_id}:${page.revision}`
}

function expired(entry: PageResult, front: string | undefined, now: number) {
  return entry.page.page_id !== front && entry.expiresAt !== undefined && entry.expiresAt <= now
}

export function usePageBodies(target: string | undefined, selected: ArtifactPage | undefined, unavailable?: "artifact" | "page") {
  const [cache, setCache] = useState<Cache>({ entries: [] })
  const settle = useCallback((result: PageResult) => {
    setCache(({ entries }) => {
      // The incoming body is already last in the DOM. Moving any sibling iframe reloads it.
      const front = result.page.page_id
      return { entries: [...entries.filter(entry => entry.page.page_id !== front), result], front }
    })
  }, [])

  const key = selected && !unavailable ? pageKey(selected) : undefined
  const now = Date.now()
  const kept = cache.entries.filter(entry => {
    if (unavailable === "artifact" || unavailable === "page" && entry.page.page_id === target) return false
    // A suspended browser can resume navigation before its eviction timer runs.
    if (expired(entry, cache.front, now)) return false
    return entry.outcome === "ready" || pageKey(entry.page) === key
  })
  const cached = kept.find(entry => entry.page.page_id === target)
  const front = cached?.page.page_id ?? cache.front
  if (kept.length !== cache.entries.length || front !== cache.front) setCache({ entries: kept, front })

  const visible = unavailable ? undefined : kept.find(entry => entry.page.page_id === front)?.page
  let nextExpiry = Infinity
  for (const entry of kept) {
    if (entry.page.page_id !== front && entry.expiresAt !== undefined) nextExpiry = Math.min(nextExpiry, entry.expiresAt)
  }
  useEffect(() => {
    if (nextExpiry === Infinity) return
    const timer = setTimeout(() => {
      const now = Date.now()
      setCache(state => ({ ...state, entries: state.entries.filter(entry => !expired(entry, state.front, now)) }))
    }, Math.max(0, nextExpiry - Date.now()))
    return () => clearTimeout(timer)
  }, [nextExpiry])

  let status: PageStatus = "loading"
  if (unavailable) status = "unavailable"
  else if (cached && !selected) status = "checking"
  else if (cached && pageKey(cached.page) === key) status = cached.outcome

  const pages = kept.filter(entry => entry.outcome !== "error").map(entry => entry.page)
  if (selected && status === "loading") pages.push(selected)
  return { pages, visible, status, settle }
}
