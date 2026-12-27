/** Loopback proxy so browser tests can use distinct sites with one archive. */
export function startOriginRelay(hostname: string) {
  const address = hostname === "localhost" ? "127.0.0.1" : hostname === "[::1]" ? "::1" : hostname
  let upstream: string | undefined
  const server = Bun.serve({
    hostname: address,
    port: 0,
    idleTimeout: 120,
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
    origin: `http://${hostname}:${server.port}`,
    forwardTo: (url: string) => { upstream = url },
    stop: () => server.stop(true),
  }
}
