import { useCallback, useContext, useRef, useState, type MouseEvent } from "react"
import { read, request } from "./api"
import {
  artifactHref, artifactSelection, attachmentHref,
  type Artifact, type ArtifactResult, type ArtifactResults,
} from "./artifact"
import { ArtifactView, type ArtifactDetail } from "./ArtifactView"
import unselected from "./artifact-unselected.svg"
import { fileIcon, Icon } from "./icons"
import { libraryURL, type LibraryView } from "./navigation"
import { ReaderSection, type ReaderRoute } from "./sections"
import { Layout, plainClick, usePagedList, useSidebar } from "./shell"

const kinds = { html: "HTML", markdown: "Markdown", text: "Plain text", image: "Images" }

function kind(type: string): string {
  const key = fileIcon(type)
  return key === "image" ? "Image" : kinds[key]
}

function currentView({ url, state }: ReaderRoute, selected: boolean): LibraryView {
  const view = selected ? state?.view : url.searchParams.get("view")
  return view === "shared" || view === "favorites" ? view : "recent"
}

type Favorite = Pick<Artifact, "artifact_id" | "favorite">
type StarredArtifact = Pick<Artifact, "artifact_id" | "title">

/** Writes and read ordering belong to the reader because a write can outlive the library pane. */
export function useArtifactLibrary() {
  const [filter, setFilter] = useState<string>()
  const [favorites, setFavorites] = useState<Record<string, { value: boolean; sequence: number }>>({})
  const requests = useRef(0)
  const [saving, setSaving] = useState<Record<string, boolean>>({})
  const [favoriteError, setFavoriteError] = useState<{ from: "list" | "detail"; id: string }>()
  const [membership, setMembership] = useState({ favorites: 0, shared: 0 })

  const invalidate = useCallback((view: "favorites" | "shared") => {
    setMembership(current => ({ ...current, [view]: current[view] + 1 }))
  }, [])

  const receiveFavorites = useCallback((entries: Favorite[], sequence: number) => {
    setFavorites((current) => {
      const next = { ...current }
      for (const { artifact_id: id, favorite } of entries) {
        if (!next[id] || next[id].sequence < sequence) next[id] = { value: favorite, sequence }
      }
      return next
    })
  }, [])

  const loadPage = useCallback(async (path: string, signal: AbortSignal) => {
    const sequence = ++requests.current
    const page = await read<ArtifactResults>(path, signal)
    if (!signal.aborted) receiveFavorites(page.artifacts, sequence)
    return page
  }, [receiveFavorites])

  const loadDetail = useCallback(async (id: string, signal: AbortSignal): Promise<ArtifactDetail> => {
    const sequence = ++requests.current
    const detail = await read<ArtifactDetail>(`/api${artifactHref(id)}`, signal)
    if (!signal.aborted) receiveFavorites([detail.artifact], sequence)
    return detail
  }, [receiveFavorites])

  async function toggleFavorite(id: string, from: "list" | "detail") {
    setSaving((current) => ({ ...current, [id]: true }))
    setFavoriteError(undefined)
    const favorite = !favorites[id]?.value
    try {
      await request(`/api/artifacts/${id}/favorite`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ favorite }),
      })
      // Reads that started before this write was confirmed can carry the old star.
      receiveFavorites([{ artifact_id: id, favorite }], ++requests.current)
      invalidate("favorites")
    } catch {
      setFavoriteError({ from, id })
    } finally {
      setSaving((current) => ({ ...current, [id]: false }))
    }
  }

  return { filter, setFilter, favorites, saving, favoriteError, loadPage, loadDetail, membership, invalidate, toggleFavorite }
}

/** Published artifacts beside the selected one. */
export function Artifacts({ library }: { library: ReturnType<typeof useArtifactLibrary> }) {
  const { route, navigate } = useContext(ReaderSection)
  const { favorites, saving, favoriteError, loadPage, loadDetail, membership, invalidate, toggleFavorite } = library
  const [query, setQuery] = useState("")
  const selection = artifactSelection(route.url.pathname)
  const id = selection?.id
  const view = currentView(route, !!selection)
  const { filter, setFilter } = library
  const [defaultFilter, setDefaultFilter] = useState(id ? undefined : "html")
  const contentType = filter ?? (id ? defaultFilter : "html")
  const resolveFilter = useCallback((type?: string) => {
    if (type) setDefaultFilter(type === "text/html" ? "html" : "")
    else setDefaultFilter(current => current ?? "html")
  }, [])
  const sidebar = useSidebar(!id, id)
  const filtered = !!(query.trim() || contentType)
  const params = new URLSearchParams({ view, limit: "50" })
  if (query.trim()) params.set("q", query.trim())
  if (contentType) params.set("kind", contentType)
  const list = usePagedList<ArtifactResults, ArtifactResult>({
    path: contentType === undefined ? null : `/api/artifacts?${params}`,
    delay: query.trim() ? 180 : 0,
    load: loadPage,
    revision: view === "recent" ? 0 : membership[view],
    items: (page) => page.artifacts,
    key: (artifact) => artifact.artifact_id,
    // A cursor carries the filters and limit, so it is sent alone.
    next: (cursor) => `/api/artifacts?${new URLSearchParams({ cursor })}`,
  })

  function changeView(next: LibraryView) {
    if (id) navigate(route.url.href, { state: { view: next }, replace: true })
    else if (view !== next) navigate(libraryURL[next])
    sidebar.show()
  }

  function star(artifact: StarredArtifact, from: "list" | "detail") {
    const id = artifact.artifact_id
    const favorite = favorites[id]?.value ?? false
    return (
      <button
        className="icon-button artifact-star"
        aria-label={`Favorite ${artifact.title}`}
        aria-pressed={favorite}
        aria-disabled={saving[id] || undefined}
        data-tip={favorite ? "Remove from favorites" : "Add to favorites"}
        onClick={() => {
          if (!saving[id]) void toggleFavorite(id, from)
        }}
      >
        <Icon name="favorites" />
      </button>
    )
  }

  function openArtifact(event: MouseEvent<HTMLAnchorElement>) {
    if (!plainClick(event)) return
    event.preventDefault()
    const href = event.currentTarget.pathname
    if (href !== route.url.pathname) navigate(href, { state: { view } })
    sidebar.chose()
  }

  return (
    <Layout
      section="artifacts"
      sidebar={sidebar}
      library={{ view, change: changeView }}
      search={{ label: "Find an artifact", value: query, onChange: setQuery }}
      filter={{
        label: "Filter by content type",
        options: [["", "All types"], ...Object.entries(kinds)],
        value: contentType ?? "html",
        onChange: setFilter,
      }}
      list={{
        ...list,
        children: <>
          {favoriteError?.from === "list" && <p className="sidebar-note" role="alert">Couldn’t save favorite. Try again.</p>}
          {list.items.map((artifact, index) => (
            <div className="artifact-entry" data-view={view} key={artifact.artifact_id}>
              <div className="artifact-row-main">
                <a
                  className={`session-row artifact-row ${artifact.artifact_id === id ? "selected" : ""}`}
                  href={artifactHref(artifact.artifact_id)}
                  data-tip={`${artifact.title}\n${kind(artifact.default_page.type)} · ${artifact.source_label}`}
                  aria-current={artifact.artifact_id === id && !selection?.page ? "page" : undefined}
                  onClick={openArtifact}
                >
                  <span className="file-icon" aria-label={kind(artifact.default_page.type)} role="img"
                    data-digit={index < 10 ? (index + 1) % 10 : undefined}>
                    <Icon name={fileIcon(artifact.default_page.type)} />
                  </span>
                  <span className="session-title">{artifact.title}</span>
                </a>
                {star(artifact, "list")}
              </div>
              <ArtifactMatches artifact={artifact} currentPage={selection?.page} open={openArtifact} />
            </div>
          ))}
        </>,
      }}
      empty={
        <>
          <p>{filtered ? "No matching artifacts." : {
            recent: "No artifacts yet. Agents publish them with Spool’s artifact tools.",
            favorites: "Star an artifact to keep it in Favorites.",
            shared: "Artifacts with public links appear here.",
          }[view]}</p>
          {filtered && (
            <button className="text-button" onClick={() => { setQuery(""); setFilter("") }}>
              Clear filters
            </button>
          )}
        </>
      }
      unselected={<figure className="artifact-unselected">
        <img src={unselected} alt="" />
        <figcaption>No artifact selected</figcaption>
      </figure>}
    >
      {selection && (
        <ArtifactView
          key={id}
          selection={selection}
          sidebar={sidebar}
          load={loadDetail}
          openPage={openArtifact}
          onType={resolveFilter}
          favorite={artifact => star(artifact, "detail")}
          favoriteError={favoriteError?.from === "detail" && favoriteError.id === id}
          onShare={() => invalidate("shared")}
        />
      )}
    </Layout>
  )
}

function ArtifactMatches({ artifact, currentPage, open }: {
  artifact: ArtifactResult
  currentPage?: string
  open: (event: MouseEvent<HTMLAnchorElement>) => void
}) {
  const { artifact_id: id, shared_page: shared, matching_pages: matches, matching_attachments: files } = artifact
  const pages = shared && !matches.some(page => page.page_id === shared.page_id) ? [shared, ...matches] : matches
  if (!pages.length && !files.length) return null
  const label = matches.length || files.length ? "Matches" : "Shared page"
  return (
    <ul className="artifact-matches" aria-label={`${label} in ${artifact.title}`}>
      {pages.map(page => (
        <li key={page.page_id}>
          <a href={artifactHref(id, page.page_id)} onClick={open}
            aria-current={page.page_id === currentPage ? "page" : undefined}>
            <span>{page.title}</span>{page.page_id === shared?.page_id && <small>Shared</small>}
          </a>
        </li>
      ))}
      {files.map(file => (
        <li key={file.attachment_id}>
          <a href={attachmentHref(id, file.attachment_id)}>{file.name}</a>
        </li>
      ))}
      {(artifact.more_matching_pages || artifact.more_matching_attachments) && <li>More matches</li>}
    </ul>
  )
}
