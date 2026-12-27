import { StrictMode, useCallback, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App"
import { Artifacts, useArtifactLibrary } from "./Artifacts"
import { Device } from "./Device"
import { currentSection, ReaderSection, type Navigate, type ReaderRoute, type Section } from "./sections"
import "./style.css"

function currentRoute(): ReaderRoute {
  return { url: new URL(location.href), state: history.state }
}

function Reader() {
  const library = useArtifactLibrary()
  const [{ target, routes }, setRoute] = useState(() => {
    const route = currentRoute()
    const target = currentSection(route.url)
    return { target, routes: { [target]: route } as Partial<Record<Section, ReaderRoute>> }
  })
  const [shown, setShown] = useState(target)
  const reveal = useCallback(() => setShown(target), [target])
  const restore = useCallback(() => {
    const route = currentRoute()
    const target = currentSection(route.url)
    setRoute(current => {
      const previous = current.routes[target]
      if (current.target === target && previous?.url.href === route.url.href &&
          previous.state?.preview === route.state?.preview && previous.state?.view === route.state?.view) return current
      return { target, routes: { ...current.routes, [target]: route } }
    })
  }, [])
  useEffect(() => {
    window.addEventListener("popstate", restore)
    window.addEventListener("hashchange", restore)
    return () => {
      window.removeEventListener("popstate", restore)
      window.removeEventListener("hashchange", restore)
    }
  }, [restore])

  // Keep the previous paint during fast loads. On slow connections let the
  // reader interact with the new section while its requests finish.
  useEffect(() => {
    if (shown === target) return
    const timer = window.setTimeout(reveal, 350)
    return () => clearTimeout(timer)
  }, [shown, target, reveal])

  const navigate = useCallback<Navigate>((href, { state, replace } = {}) => {
    const current = currentRoute()
    const url = new URL(href, current.url)
    if (url.href === current.url.href &&
        state?.preview === current.state?.preview && state?.view === current.state?.view) return
    if (replace) history.replaceState(state ?? null, "", url)
    else history.pushState(state ?? null, "", url)
    restore()
  }, [restore])

  return (["artifacts", "sessions"] as const).map(section => {
    if (section !== target && section !== shown) return null
    const visible = section === shown
    return (
      <ReaderSection key={section} value={{ target, route: routes[section]!, visible, navigate, reveal: visible ? undefined : reveal }}>
        {section === "sessions" ? <App /> : <Artifacts library={library} />}
      </ReaderSection>
    )
  })
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {location.pathname === "/device" ? <Device /> : <Reader />}
  </StrictMode>,
)
