import type { Archive } from "../plugin/src/archive"

/** Exercise the machine API directly in archive tests. Installed tools use the local socket. */
export function testArchive(url: string, token: string): Archive {
  return {
    url,
    fetch(route, init) {
      return fetch(`${this.url}${route}`, {
        ...init, redirect: "error", credentials: "omit",
        headers: { authorization: `Bearer ${token}`, ...init.headers },
      })
    },
  }
}
