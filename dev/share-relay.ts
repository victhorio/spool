/** Loopback proxy for the public hostname in a local two-origin setup. */
export function startShareRelay(port = 0) {
  let upstream: string | undefined
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(request) {
      if (!upstream) return new Response(null, { status: 503 })
      const { pathname, search } = new URL(request.url)
      return fetch(`${upstream}${pathname}${search}`, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: "manual",
      })
    },
  })
  return {
    origin: `http://localhost:${server.port}`,
    forwardTo: (url: string) => { upstream = url },
    stop: () => server.stop(true),
  }
}
