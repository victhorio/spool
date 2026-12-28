import { useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { read } from "./api"
import { Icon, SpoolMark } from "./icons"
import { libraryURL, sessionsURL, useNavigation, viewKeys, views, type LibraryView } from "./navigation"
import { Tooltips } from "./tooltips"
import { ListPicker, choiceLabel, type ListChoice } from "./ListPicker"
import { ReaderSection, useSectionReady, type Section } from "./sections"

const narrow = "(max-width: 720px)"

/** Whether a click on a link is a plain one, which the page handles itself. */
export function plainClick(event: MouseEvent): boolean {
  return !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
}

/**
 * The sidebar opens beside the page on wide screens and over it on narrow
 * ones, where choosing an item closes it.
 */
export function useSidebar(openOnMobile = false, artifact?: string | null) {
  const [mobile, setMobile] = useState(() => window.matchMedia(narrow).matches)
  const [open, setOpen] = useState(() => !window.matchMedia(narrow).matches || openOnMobile)
  const search = useRef<HTMLInputElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const closer = useRef<HTMLButtonElement>(null)
  const focus = useRef<"open" | "close" | "search">(undefined)
  const previousArtifact = useRef(artifact)

  function show() {
    if (open) return
    focus.current = "open"
    setOpen(true)
  }

  function close() {
    if (!open) return
    focus.current = "close"
    setOpen(false)
  }

  function focusSearch() {
    if (open) search.current?.select()
    else {
      focus.current = "search"
      setOpen(true)
    }
  }

  useLayoutEffect(() => {
    if (mobile && previousArtifact.current !== artifact) {
      if (open === !!artifact) focus.current = artifact ? "close" : "open"
      setOpen(!artifact)
    }
    previousArtifact.current = artifact
  }, [artifact, mobile, open])

  useLayoutEffect(() => {
    if (focus.current === "search" && open) search.current?.select()
    else if (focus.current === "open" && open) closer.current?.focus()
    else if (focus.current === "close" && !open) opener.current?.focus()
    else return
    focus.current = undefined
  }, [open])

  useEffect(() => {
    const viewport = window.matchMedia(narrow)
    const onResize = () => {
      setMobile(viewport.matches)
      setOpen(!viewport.matches)
    }
    viewport.addEventListener("change", onResize)
    return () => viewport.removeEventListener("change", onResize)
  }, [])

  return {
    mobile,
    open,
    show,
    close,
    toggle: open ? close : show,
    search,
    opener,
    closer,
    focusSearch,
    /** Closes the sidebar if it covers the page. */
    chose: () => { if (mobile) close() },
  }
}

const listError = "Couldn’t load the archive. Please try again."

/**
 * A list whose first page loads from `path`, `delay` ms after it last changed
 * so typing settles, and whose later pages load from `next(cursor)` on request.
 */
export function usePagedList<Page extends { next_cursor: string | null }, Item>({
  path,
  delay,
  items,
  key,
  next,
  load = read<Page>,
  revision,
}: {
  path: string | null
  delay: number
  items: (page: Page) => Item[]
  key: (item: Item) => string
  next: (cursor: string) => string
  load?: (path: string, signal: AbortSignal) => Promise<Page>
  revision?: number
}) {
  const [loaded, setLoaded] = useState<Item[]>([])
  const [first, setFirst] = useState<Page>()
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [failure, setFailure] = useState<{ path: string; text: string }>()
  const [attempt, setAttempt] = useState(0)
  const lifetime = useRef<AbortController | null>(null)
  const [requestedPath, setRequestedPath] = useState(path)
  const [loadedPath, setLoadedPath] = useState<string>()
  const error = failure?.path === path ? failure.text : ""

  useEffect(() => {
    if (path === null) return
    const controller = new AbortController()
    lifetime.current = controller
    setRequestedPath(path)
    setLoading(true)
    setLoadingMore(false)
    setFailure(undefined)
    setCursor(null)
    const timer = setTimeout(() => {
      void load(path, controller.signal)
        .then((page) => {
          if (controller.signal.aborted) return
          setLoaded(items(page))
          setLoadedPath(path)
          setFirst(page)
          setCursor(page.next_cursor)
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setLoaded([])
            setFailure({ path, text: listError })
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false)
        })
    }, delay)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [path, attempt, load, revision])

  async function more() {
    if (loadedPath !== path || !cursor || loading || loadingMore) return
    setLoadingMore(true)
    setFailure(undefined)
    const signal = lifetime.current!.signal
    try {
      const page = await load(next(cursor), signal)
      if (signal.aborted) return
      setLoaded((current) => {
        const merged = new Map(current.map((item) => [key(item), item]))
        for (const item of items(page)) merged.set(key(item), item)
        return [...merged.values()]
      })
      setCursor(page.next_cursor)
    } catch {
      if (!signal.aborted) setFailure({ path, text: listError })
    } finally {
      if (!signal.aborted) setLoadingMore(false)
    }
  }

  return {
    items: loaded,
    pending: loadedPath !== path && !error,
    /** The first page, for what it says about the whole list. */
    first,
    more: loadedPath === path && cursor ? more : undefined,
    loading: requestedPath !== path || loading,
    loadingMore,
    error,
    /** Retries whatever failed: the next page, or the first. */
    retry: () => (loadedPath === path && cursor ? void more() : setAttempt((value) => value + 1)),
    loadedPath,
  }
}

type Sidebar = ReturnType<typeof useSidebar>

export function Topbar({ section, sidebar, title, children }: {
  section: Section; sidebar: Sidebar; title?: string; children?: ReactNode
}) {
  const name = section === "sessions" ? "Sessions" : "Artifacts"
  return (
    <header className="topbar">
      {!sidebar.open && (
        <button ref={sidebar.opener} className="icon-button" aria-label={`Show ${section}`} data-tip="Show sidebar" aria-keyshortcuts="B"
          aria-controls={`${section}-sidebar`} aria-expanded={false} onClick={sidebar.show}>
          <Icon name="panel" size={19} />
        </button>
      )}
      <div className="topbar-path">
        <span className="crumb"><Icon name={section} /> {name}</span>
        {title && <><span className="slash">/</span>
          <h1 className="topbar-title" data-tip={title}>{title}</h1></>}
      </div>
      {children}
    </header>
  )
}

export function Layout({ section, sidebar, library, search, sort, filter, list, empty, children }: {
  section: Section
  sidebar: Sidebar
  library?: { view: LibraryView; change: (view: LibraryView) => void }
  search: { label: string; value: string; onChange: (value: string) => void }
  sort?: ListChoice
  filter?: ListChoice
  list: ReturnType<typeof usePagedList> & { children: ReactNode }
  empty: ReactNode
  children?: ReactNode
}) {
  const rows = useRef<HTMLElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const { target, route, navigate } = useContext(ReaderSection)
  const visible = useSectionReady(!list.loading && ((sidebar.mobile && sidebar.open) ||
    (!children && (!list.items.length || !!library))))
  const active = target === section
  useLayoutEffect(() => {
    if (rows.current) rows.current.scrollTop = 0
  }, [list.loadedPath])
  useLayoutEffect(() => {
    root.current?.querySelectorAll<HTMLDialogElement>("dialog[open]").forEach(dialog => dialog.close())
    root.current?.querySelectorAll<HTMLElement>("[popover]:popover-open").forEach(popover => popover.hidePopover())
  }, [route.url.href, active])
  function switchSection(event: MouseEvent<HTMLAnchorElement>) {
    if (!plainClick(event)) return
    event.preventDefault()
    if (event.currentTarget.hasAttribute("aria-current")) {
      library?.change("recent")
    } else navigate(event.currentTarget.href)
  }
  const [picker, setPicker] = useState<"filter" | "sort">()
  const trigger = useRef<HTMLButtonElement>(null)
  function closePicker(restoreFocus = false) {
    setPicker(undefined)
    if (restoreFocus) trigger.current?.focus()
  }
  const choice = picker === "filter" ? filter : picker === "sort" ? sort : undefined
  function openPicker(name: "filter" | "sort") {
    sidebar.show()
    setPicker(current => current === name ? undefined : name)
  }
  function control(name: "filter" | "sort", option: ListChoice) {
    const active = option.value !== option.options[0]?.[0]
    const key = name === "filter" ? "F" : "O"
    return (
      <button ref={picker === name ? trigger : undefined} className="icon-button list-option" aria-label={option.label}
        aria-keyshortcuts={key}
        data-tip={picker ? undefined : `${option.label}: ${choiceLabel(option) ?? option.value}`}
        aria-haspopup="listbox" aria-expanded={picker === name} data-active={active || undefined}
        onMouseDown={event => { if (picker) event.preventDefault() }}
        onClick={() => openPicker(name)}>
        <Icon name={name === "sort" && active ? "folder" : name} size={18} />
      </button>
    )
  }
  function choose(index: number) {
    if (list.pending) return
    const row = rows.current?.querySelectorAll<HTMLAnchorElement>("a.session-row")[index]
    row?.scrollIntoView({ block: "nearest" })
    row?.click()
  }
  const palette = useNavigation({
    library, search: sidebar.focusSearch, choose,
    filter: filter && (() => openPicker("filter")),
    sort: sort && (() => openPicker("sort")),
    show: sidebar.show,
    toggle: sidebar.toggle,
    escape: () => {
      sidebar.search.current?.blur()
      sidebar.chose()
    },
  })
  const heading = library ? views[library.view] : "Sessions"
  const scope = filter?.value && choiceLabel(filter)
  const listStatus = <>
    {list.loading && !list.items.length && <p className="sidebar-note" role="status">Loading {section}…</p>}
    {list.error && (
      <div className="sidebar-note" role="alert">
        <p>{list.error}</p>
        <button className="text-button" onClick={list.retry}>Try again</button>
      </div>
    )}
  </>
  return (
    <div ref={root} className="app" data-staging={!visible || undefined} inert={!active || !visible}>
      {sidebar.mobile && sidebar.open && (
        <button className="sidebar-backdrop" aria-label={`Close ${section}`} tabIndex={-1}
          onClick={sidebar.close} />
      )}
      <aside id={`${section}-sidebar`} className="sidebar" aria-label={library ? "Artifacts" : "Session archive"}
        hidden={!sidebar.open}>
        <div className="brand-row">
          <a className="brand" href="/" aria-label="Spool home" onClick={event => {
            if (!plainClick(event)) return
            event.preventDefault()
            navigate("/")
          }}><SpoolMark />Spool</a>
          <button ref={sidebar.closer} className="icon-button" aria-label={`Hide ${section}`} data-tip="Hide sidebar" aria-keyshortcuts="B"
            onClick={sidebar.close}>
            <Icon name="panel" size={19} />
          </button>
        </div>
        <nav className="modes" aria-label="Archive section">
          <a href={libraryURL.recent} onClick={switchSection} aria-current={target === "artifacts" ? "page" : undefined}>
            <Icon name="artifacts" />Artifacts
          </a>
          <a href={sessionsURL} onClick={switchSection} aria-current={target === "sessions" ? "page" : undefined}>
            <Icon name="sessions" />Sessions
          </a>
        </nav>
        <div className="sidebar-controls">
          <div className="search-field">
            <Icon name="search" />
            <input ref={sidebar.search} aria-label={search.label} aria-keyshortcuts="/" placeholder={scope ? `Search ${scope}` : "Search"}
              value={search.value} onChange={event => search.onChange(event.target.value)} />
            {search.value
              ? <button aria-label="Clear search text" onClick={() => { search.onChange(""); sidebar.focusSearch() }}><Icon name="close" /></button>
              : <kbd>/</kbd>}
          </div>
          {sort && control("sort", sort)}
          {filter && control("filter", filter)}
          {choice && <ListPicker key={picker} choice={choice} close={closePicker} />}
        </div>
        {library && (
          <div className="artifact-filters" role="group" aria-label="Artifact views">
            {(Object.keys(views) as LibraryView[]).map((value) => (
              <button key={value} data-tip={views[value]} aria-keyshortcuts={viewKeys[value]}
                aria-pressed={value === library.view} onClick={() => library.change(value)}>{views[value]}</button>
            ))}
          </div>
        )}
        <nav ref={rows} className="session-list" tabIndex={-1} data-digits={palette.digits || undefined}
          aria-busy={list.pending} inert={list.pending && list.items.length > 0}
          aria-label={library ? "Artifact list" : "Sessions"}>
          {listStatus}
          {!list.loading && !list.error && !list.items.length && <div className="sidebar-note">{empty}</div>}
          {list.children}
          {list.more && !list.error && !list.pending && (
            <button className="more-sessions text-button" disabled={list.loadingMore} onClick={list.more}>
              {list.loadingMore ? "Loading…" : `Load more ${section}`}
            </button>
          )}
        </nav>
      </aside>
      <main className="main" inert={sidebar.mobile && sidebar.open}>
        {children || <>
          <Topbar sidebar={sidebar} section={section} title={library && heading} />
          {!sidebar.open && listStatus}
          {!list.loading && !list.error && <div className="empty-pane">
            {list.items.length > 0
              ? <button className="text-button" onClick={sidebar.focusSearch}>Choose {library ? "an artifact" : "a session"}</button>
              : library && library.view !== "recent" && !search.value
                ? <button className="text-button" onClick={() => library.change("recent")}>Browse recent artifacts</button>
                : !sidebar.open && empty}
          </div>}
        </>}
      </main>
      {palette.dialog}
      {active && <Tooltips />}
    </div>
  )
}
