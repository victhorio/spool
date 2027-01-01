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

// Moving a live iframe in the DOM reloads it. Preserve insertion order, even on
// a cache hit. A replacement revision takes its page's place in the two-page limit.
function retain({ entries, front }: Cache, result: PageResult): Cache {
  const id = result.page.page_id
  const sibling = front === id
    ? entries.find(item => item.page.page_id !== id)
    : entries.find(item => item.page.page_id === front)
  return { entries: sibling ? [sibling, result] : [result], front: id }
}

export function usePageBodies(target: string | undefined, selected: ArtifactPage | undefined, unavailable?: "artifact" | "page") {
  const [cache, setCache] = useState<Cache>({ entries: [] })
  const settle = useCallback((result: PageResult) => setCache(previous => retain(previous, result)), [])

  const key = selected && !unavailable ? pageKey(selected) : undefined
  const kept = cache.entries.filter(({ page, outcome, expiresAt }) => {
    if (unavailable === "artifact" || unavailable === "page" && page.page_id === target) return false
    // A suspended browser can resume navigation before its eviction timer runs.
    if (expiresAt !== undefined && page.page_id !== cache.front && expiresAt <= Date.now()) return false
    return outcome === "ready" || pageKey(page) === key
  })
  const cached = kept.find(entry => entry.page.page_id === target)
  const front = cached?.page.page_id ?? cache.front
  if (kept.length !== cache.entries.length || front !== cache.front) setCache({ entries: kept, front })

  const visible = unavailable ? undefined : kept.find(entry => entry.page.page_id === front)?.page
  const inactive = kept.find(entry => entry.page !== visible && entry.expiresAt !== undefined)
  useEffect(() => {
    if (inactive?.expiresAt === undefined) return
    const timer = setTimeout(() => {
      setCache(state => state.front === inactive.page.page_id ? state :
        { ...state, entries: state.entries.filter(item => item !== inactive) })
    }, Math.max(0, inactive.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [inactive])

  let status: PageStatus = "loading"
  if (unavailable) status = "unavailable"
  else if (cached && !selected) status = "checking"
  else if (cached && pageKey(cached.page) === key) status = cached.outcome

  const pages = kept.filter(entry => entry.outcome !== "error").map(entry => entry.page)
  if (selected && status === "loading") pages.push(selected)
  return { pages, visible, status, settle }
}
