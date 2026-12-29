import { useContext, useEffect, useEffectEvent, useRef, useState } from "react"
import { read, sessionLink, title, type SessionPage } from "./api"
import { artifactHref, type ArtifactResults } from "./artifact"
import { fileIcon, Icon, type IconName } from "./icons"
import { ReaderSection, type ReaderRoute } from "./sections"
import "./navigation.css"

export const views = { recent: "Recent", favorites: "Favorites", shared: "Shared" } as const
export type LibraryView = keyof typeof views
export const sessionsURL = "/?section=sessions"
export const libraryURL = { recent: "/", favorites: "/artifacts?view=favorites", shared: "/artifacts?view=shared" }
export const viewKeys = { recent: "R", favorites: "A", shared: "H" }

type Action = {
  label: string
  icon: IconName
  hint?: string
  group?: "Artifacts" | "Sessions"
  run: () => void
}

type Navigation = {
  library?: { view: LibraryView; change: (view: LibraryView) => void }
  search: () => void
  toggle: () => void
  show: () => void
  escape: () => void
  choose: (index: number) => void
  filter?: () => void
  sort?: () => void
}

export function useNavigation({ library, search, toggle, show, escape, choose, filter, sort }: Navigation) {
  const { target, route, navigate, visible } = useContext(ReaderSection)
  const active = visible && target === (library ? "artifacts" : "sessions")
  const [paletteRoute, setPaletteRoute] = useState<ReaderRoute>()
  const palette = active && route === paletteRoute
  const [digits, setDigits] = useState(false)
  const open = () => { setDigits(false); setPaletteRoute(route) }
  const sessions = () => library ? navigate(sessionsURL) : show()
  function change(view: LibraryView) {
    if (library) library.change(view)
    else navigate(libraryURL[view])
  }

  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (!active || event.defaultPrevented || event.isComposing || event.altKey) return
    const key = event.key.toLowerCase()
    if (document.querySelector("dialog[open]")) {
      if (palette && (event.metaKey || event.ctrlKey) && key === "k") {
        event.preventDefault()
        setPaletteRoute(undefined)
      }
      return
    }
    if (event.metaKey || event.ctrlKey) {
      if (key === "k" && !event.shiftKey) {
        event.preventDefault()
        open()
      }
      return
    }
    const target = event.target as HTMLElement | null
    if (key === "escape" && target?.ownerDocument === document) {
      escape()
      return
    }
    if (event.repeat || target?.isContentEditable || target?.closest?.("input, textarea, select, [role=textbox]")) return
    if (event.shiftKey) {
      if (key === "shift") {
        setDigits(true)
        return
      }
      if (/^Digit\d$/.test(event.code)) choose((Number(event.code.slice(-1)) + 9) % 10)
      else return
    } else if (key === "/") search()
    else if (key === "b") toggle()
    else if (key === "a") change("favorites")
    else if (key === "r") change("recent")
    else if (filter && key === "f") filter()
    else if (sort && key === "o") sort()
    else if (key === "h") change("shared")
    else if (key === "s") sessions()
    else return
    event.preventDefault()
  })

  useEffect(() => {
    const handle = (event: KeyboardEvent) => keydown(event)
    const reset = () => setDigits(false)
    const release = (event: KeyboardEvent) => { if (event.key === "Shift") reset() }
    window.addEventListener("keydown", handle)
    window.addEventListener("keyup", release)
    window.addEventListener("blur", reset)
    return () => {
      window.removeEventListener("keydown", handle)
      window.removeEventListener("keyup", release)
      window.removeEventListener("blur", reset)
    }
  }, [])

  const actions: Action[] = [
    library
      ? { icon: "sessions", label: "Sessions", hint: "S", run: sessions }
      : { icon: "artifacts", label: "Artifacts", run: () => change("recent") },
    ...(Object.keys(views) as LibraryView[]).map(view => ({
      icon: view, label: views[view], hint: viewKeys[view], run: () => change(view),
    })),
    { icon: "search", label: library ? `Search ${views[library.view]}` : "Search sessions", hint: "/", run: search },
    ...(filter ? [{ icon: "filter" as const, label: library ? "Filter by content type" : "Filter by source", hint: "F", run: filter }] : []),
    ...(sort ? [{ icon: "sort" as const, label: "Order by", hint: "O", run: sort }] : []),
    { icon: "panel", label: "Toggle sidebar", hint: "B", run: toggle },
  ]
  return { digits, dialog: palette && <Palette actions={actions} view={library?.view} close={() => setPaletteRoute(undefined)} /> }
}

function Palette({ actions, view, close }: { actions: Action[]; view?: LibraryView; close: () => void }) {
  const { navigate } = useContext(ReaderSection)
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const [results, setResults] = useState<Action[]>([])
  const [status, setStatus] = useState("")
  const q = query.trim()
  const filtered = actions.filter(item => item.label.toLowerCase().includes(q.toLowerCase()))
  const items = [...filtered, ...results]

  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])

  useEffect(() => {
    if (!q) return
    const controller = new AbortController()
    const { signal } = controller
    const params = new URLSearchParams({ q, limit: "6" })
    const timer = setTimeout(async () => {
      const [files, sessions] = await Promise.allSettled([
        read<ArtifactResults>(`/api/artifacts?${params}`, signal),
        read<SessionPage>(`/api/sessions?${params}`, signal),
      ])
      if (signal.aborted) return
      const matches: Action[] = []
      if (files.status === "fulfilled") for (const file of files.value.artifacts) {
        matches.push({ group: "Artifacts", icon: fileIcon(file.default_page.type), label: file.title, hint: file.source_label,
          run: () => navigate(artifactHref(file.artifact_id, file.matching_pages[0]?.page_id), { state: view ? { view } : undefined }) })
      }
      if (sessions.status === "fulfilled") for (const session of sessions.value.sessions) {
        matches.push({ group: "Sessions", icon: "sessions", label: title(session), hint: session.source_label,
          run: () => navigate(sessionLink(session)) })
      }
      setResults(matches)
      setStatus(files.status === "rejected" || sessions.status === "rejected" ? "Some results are unavailable." : "")
    }, 160)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [q, view, navigate])

  useEffect(() => {
    dialog.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" })
  }, [index, results])

  function select(item: Action) {
    dialog.current?.close()
    close()
    item.run()
  }

  return (
    <dialog className="palette" aria-label="Jump to" ref={dialog} onCancel={close}
      onClick={event => { if (event.target === event.currentTarget) close() }}>
      <div>
        <div className="palette-field">
          <Icon name="search" size={20} />
          <input autoFocus role="combobox" aria-label="Jump to" aria-expanded="true" aria-controls="destinations"
            aria-autocomplete="list" aria-activedescendant={items[index] ? `destination-${index}` : undefined}
            placeholder="Search artifacts, sessions, and commands…" value={query}
            onChange={event => {
              const value = event.target.value
              if (value.trim() !== q) {
                setIndex(0)
                setResults([])
                setStatus(value.trim() ? "Searching…" : "")
              }
              setQuery(value)
            }}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return
              if (event.key === "Enter" && items[index]) select(items[index])
              else if (items.length && (event.key === "ArrowDown" || event.key === "ArrowUp"))
                setIndex((index + items.length + (event.key === "ArrowDown" ? 1 : -1)) % items.length)
              else return
              event.preventDefault()
              event.stopPropagation()
            }}
          />
          <button onClick={close} aria-label="Close palette"><kbd>Esc</kbd></button>
        </div>
        <div role="listbox" id="destinations" aria-label="Destinations">
          {items.map((item, i) => (
            <div role="option" key={i} id={`destination-${i}`} aria-selected={index === i}
              onMouseMove={() => setIndex(i)} onClick={() => select(item)}>
              <Icon name={item.icon} />
              <span>{item.label}</span>
              {item.group ? <small>{item.group} · {item.hint}</small> : item.hint && <kbd>{item.hint}</kbd>}
            </div>
          ))}
          {(status || !items.length) && <p role="status">{status || "No matches"}</p>}
        </div>
        <footer><kbd>↑</kbd><kbd>↓</kbd> Navigate <kbd>↵</kbd> Open</footer>
      </div>
    </dialog>
  )
}
