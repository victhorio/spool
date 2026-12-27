import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { startAccess } from "../../dev/access"
import { command, waitFor } from "../../dev/command"
import { LocalStack, type Source } from "../../dev/stack"

const [firstImage, secondImage] = process.argv.slice(2)
assert(firstImage && secondImage)
const root = await mkdtemp(".local/aot-trial-")
const stack = new LocalStack(root)
const restoreSignals = stack.handleSignals()
const containers: string[] = []
const access = await startAccess()
const readerHeaders = { "cf-access-jwt-assertion": access.assertion }

function reservePorts() {
  const listeners: Bun.Server<undefined>[] = []
  try {
    while (listeners.length < 2) {
      const port = 20_000 + Math.floor(Math.random() * 10_000)
      try {
        listeners.push(Bun.serve({ hostname: "0.0.0.0", port, fetch: () => new Response(null) }))
      } catch (error) {
        if ((error as { code?: string }).code !== "EADDRINUSE") throw error
      }
    }
    return listeners.map(listener => listener.port!)
  } finally {
    for (const listener of listeners) listener.stop(true)
  }
}

async function start(image: string, db: string, origins: { reader: string; shareReader?: string; preview: string; share: string }) {
  const [port, internal] = reservePorts()
  const name = `${stack.project}-aot-${containers.length}`
  containers.push(name)
  const env = {
    ...access.env,
    DATABASE_URL: `postgres://spool:local-spool-only@${db}/spool`,
    PORT: `${port}`,
    SPOOL_INTERNAL_PORT: `${internal}`,
    SPOOL_COMPRESS_DETAILS: "1",
    PUBLIC_SHARE_ORIGIN: origins.share,
    PUBLIC_SHARE_READER_ORIGIN: origins.shareReader ?? origins.reader,
    ARTIFACT_PREVIEW_ORIGIN: origins.preview,
    ARTIFACT_READER_ORIGIN: origins.reader,
  }
  await command(["docker", "run", "--detach", "--init", "--name", name, "--network", "host", "--memory", "512m",
    ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), image])
  const url = `http://127.0.0.1:${port}`
  await waitFor(name, async () => {
    const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(750) }).catch(() => undefined)
    return response?.ok || undefined
  }, 15000, stack.signal)
  return { name, url }
}

async function source(container: string, label: string): Promise<Source> {
  return JSON.parse(await command(["docker", "exec", container, "spool-server", "source", "add", "--label", label]))
}

async function runHttp(images: string[], db: string) {
  const origins = { reader: "https://reader.example.invalid", preview: "http://localhost:29991", share: "https://share.example.invalid" }
  const servers = []
  for (const image of images) servers.push(await start(image, db, origins))
  const baseline = servers[0]!
  const { token } = await source(baseline.name, "synthetic-aot-http")
  async function publish(title: string, type: string, body: string | Blob) {
    const response = await fetch(`${baseline.url}/v1/artifacts?${new URLSearchParams({ title })}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": type },
      body,
      signal: stack.signal,
    })
    assert.equal(response.status, 201)
    return (await response.json()).artifact.id as string
  }
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKE0AAAAASUVORK5CYII=", "base64")
  const asset = await publish("Synthetic chart", "image/png", new Blob([png]))
  const imagePath = `/artifacts/${asset}/content`
  const tail = `<picture><source srcset="${imagePath} 1x, ${origins.reader}${imagePath} 2x"><img src="${imagePath}" alt="Chart"></picture><a href="/sessions/ses_fixture">Background</a>`
  const heading = '<!doctype html><meta charset="utf-8"><h1>Port traffic</h1>'
  const paragraph = "<p>Traffic changes on weekdays. The harbor connects the waterfront with the main transfer station.</p>"
  function report(size: number, nearLimit: boolean) {
    const padding = size - Buffer.byteLength(heading + tail)
    return heading + (nearLimit ? "x".repeat(padding)
      : paragraph.repeat(Math.floor(padding / paragraph.length)) + " ".repeat(padding % paragraph.length)) + tail
  }
  const result = []
  for (const [size, samples] of [[4096, 28], [338_944, 24], [32 * 1024 * 1024, 5]] as const) {
    const id = await publish(`Synthetic report · ${size}`, "text/html", report(size, size > 1_000_000))
    const permission = await fetch(`${baseline.url}/api/artifacts/${id}/preview`, { method: "POST", headers: readerHeaders })
    assert.equal(permission.status, 201)
    const preview = new URL((await permission.json()).url)
    assert(preview.pathname.endsWith("/frame"))
    const request = async (url: string) => {
      const started = performance.now()
      const response = await fetch(url + preview.pathname, { headers: { host: preview.host }, signal: AbortSignal.timeout(5500) })
      const body = Buffer.from(await response.arrayBuffer())
      const ms = performance.now() - started
      assert.equal(response.status, 200)
      assert.match(response.headers.get("content-security-policy") ?? "", /^sandbox allow-scripts/)
      assert(body.includes(`${preview.origin}${preview.pathname.replace(/\/frame$/, "")}/image/${asset}`))
      assert(body.includes("spool-artifact-ready"))
      return { body, ms }
    }
    const expected = await request(baseline.url)
    for (const server of servers) assert((await request(server.url)).body.equals(expected.body))
    const timings = servers.map(() => [] as number[])
    for (let sample = 0; sample < samples; sample++) {
      for (let offset = 0; offset < servers.length; offset++) {
        const index = (sample + offset) % servers.length
        const { body, ms } = await request(servers[index]!.url)
        assert(body.equals(expected.body))
        timings[index]!.push(ms)
      }
    }
    result.push({ size, samples, variants: images.map((image, index) => {
      const sorted = timings[index]!.sort((a, b) => a - b)
      return { image, p50ms: sorted[Math.ceil(samples * .5) - 1], p95ms: sorted[Math.ceil(samples * .95) - 1] }
    }) })
  }
  const memory = []
  for (const [index, server] of servers.entries()) {
    const limits = await command(["docker", "inspect", "--format", "{{.HostConfig.Memory}} {{.State.OOMKilled}}", server.name])
    assert.equal(limits, "536870912 false")
    const [peak, ...eventLines] = (await command(["docker", "exec", server.name, "cat",
      "/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory.events"])).split("\n")
    for (const line of eventLines) if (/^oom(?:_kill)? /.test(line)) assert.equal(line.split(" ")[1], "0", line)
    memory.push({ image: images[index], peakBytes: Number(peak), oom: false })
  }
  console.log(JSON.stringify({ previews: result, memory }, null, 2))
}

try {
  await stack.compose("up", "--detach", "--wait", "db")
  const address = await stack.compose("port", "db", "5432")
  assert(address.startsWith("127.0.0.1:"))
  await runHttp([firstImage, secondImage], address)
} catch (error) {
  for (const container of containers) console.error(await command(["docker", "logs", "--tail", "35", container]).catch(() => ""))
  throw error
} finally {
  access.stop()
  for (const container of containers) await command(["docker", "rm", "-f", container]).catch(() => {})
  try { await stack.down(true) } finally { restoreSignals(); await rm(root, { recursive: true, force: true }) }
}
