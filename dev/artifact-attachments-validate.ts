import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { waitFor } from "./command"
import { RetrievalRuntime } from "./retrieval-fixture/runtime"
import { buildDaemon } from "./spool-client"
import type { Source } from "./stack"

const repository = path.resolve(import.meta.dir, "..")
const root = await mkdtemp(path.join(tmpdir(), "sa-"))
const stack = new RetrievalRuntime(root, repository)
const releaseSignals = stack.handleSignals()
let daemon: ReturnType<typeof Bun.spawn> | undefined
const signal = AbortSignal.any([stack.signal, AbortSignal.timeout(120_000)])
const attachmentType = "application/vnd.spool.attachment-batch"
type Attachment = { attachment_id: string; name: string; type: string; size: number }

function batch(...files: { name: string; type?: string; body: Uint8Array<ArrayBuffer> }[]): RequestInit {
  const manifest = files.map(({ name, type, body }) => ({ name, type, size: body.byteLength }))
  return { method: "POST", headers: { "content-type": attachmentType },
    body: new Blob([JSON.stringify(manifest) + "\n", ...files.map(file => file.body)]) }
}

function document(method: string, body: BodyInit, type: string): RequestInit {
  return { method, headers: { "content-type": type }, body }
}

async function expectJson(res: Promise<Response>, status: number) {
  const response = await res
  const text = await response.text()
  assert.equal(response.status, status, `${response.url}: ${text}`)
  return JSON.parse(text)
}

async function render(header: object, text: string) {
  const worker = Bun.spawn([path.join(root, "spool-artifact-worker")], { stdin: "pipe", stdout: "pipe", env: {} })
  worker.stdin.write(`${JSON.stringify(header)}\n${text}`)
  worker.stdin.end()
  const markup = await new Response(worker.stdout).text()
  assert.equal(await worker.exited, 0)
  return markup
}

try {
  const [daemonBuild, archive] = await Promise.allSettled([buildDaemon(), stack.up()])
  if (daemonBuild.status === "rejected") throw daemonBuild.reason
  if (archive.status === "rejected") throw archive.reason
  const primary: Source = JSON.parse(await stack.admin("source", "add", "--label", "Attachment fixture"))
  const settings = path.join(root, "d")
  await mkdir(settings, { mode: 0o700 })
  const tokenFile = path.join(settings, "source.token")
  await writeFile(tokenFile, primary.token, { mode: 0o600 })
  await writeFile(path.join(settings, "config.json"), JSON.stringify({
    url: stack.url, tokenFile, opencode: path.join(root, "unavailable-opencode"),
  }), { mode: 0o600 })
  daemon = Bun.spawn([daemonBuild.value, "daemon", settings], {
    cwd: root, env: stack.env, stdin: "ignore", stdout: "ignore", stderr: "inherit",
  })
  const socket = path.join(settings, "spool.sock")
  await waitFor("fixture daemon", () => fetch("http://spool/local/status", { unix: socket, signal })
    .then(result => result.ok, () => undefined), 5000, signal)
  const local = (route: string, init: RequestInit = {}) => fetch(`http://spool${route}`, { ...init, unix: socket, signal })
  const send = (route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${primary.token}`)
    return fetch(stack.url + route, { ...init, headers, signal })
  }
  async function create(title: string) {
    return (await expectJson(local("/v1/artifacts", document("POST", JSON.stringify({ title }), "application/json")), 201)).artifact_id as string
  }
  async function page(artifact: string, title: string, text: string, type: string) {
    return (await expectJson(local(`/v1/artifacts/${artifact}/pages?${new URLSearchParams({ title })}`,
      document("POST", text, type)), 201)).page_id as string
  }
  const attachments = (artifact: string) => `/v1/artifacts/${artifact}/attachments`
  const file = (id: string) => `/v1/attachments/${id}/content`
  const artifact = await create("Attachment fixture")
  const other = await create("Another artifact")
  const screenshot = { name: "結果 & 100%.png", type: "image/png", body: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10) }
  const limit = 32 * 1024 * 1024
  const manifestBytes = Buffer.byteLength(JSON.stringify([
    { name: screenshot.name, type: screenshot.type, size: screenshot.body.length }, { name: "data.bin", size: limit },
  ]) + "\n")
  const data = { name: "data.bin", body: new Uint8Array(limit - manifestBytes - screenshot.body.length) }
  for (let i = 0; i < data.body.length; i++) data.body[i] = (i ^ (i >> 10)) % 251
  const empty = { name: "empty.txt", type: "text/plain", body: new Uint8Array() }
  const uploaded: Attachment[] = (await expectJson(local(attachments(artifact), batch(screenshot, data)), 201)).attachments
  const [shot, bytes] = uploaded as [Attachment, Attachment]
  const blank: Attachment = (await expectJson(local(attachments(artifact), batch(empty)), 201)).attachments[0]
  assert.deepEqual(uploaded.map(({ name, type, size }) => [name, type, size]), [
    [screenshot.name, screenshot.type, screenshot.body.length], [data.name, "application/octet-stream", data.body.length],
  ])
  const otherShot: Attachment = (await expectJson(local(attachments(other), batch(screenshot)), 201)).attachments[0]
  assert.notEqual(shot.attachment_id, otherShot.attachment_id)

  for (const [attachment, expected] of [[shot, screenshot], [bytes, data], [blank, empty]] as const) {
    const download = await local(file(attachment.attachment_id))
    assert.equal(download.status, 200)
    assert.equal(download.headers.get("content-length"), String(expected.body.length))
    assert.equal(download.headers.get("content-type"), attachment.type)
    assert.equal(download.headers.get("content-disposition"), `attachment; filename*=UTF-8''${encodeURIComponent(attachment.name)}`)
    assert.equal(download.headers.get("spool-reader-url"), stack.url)
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), expected.body)
  }
  assert.equal((await fetch(stack.url + file(shot.attachment_id), { signal })).status, 401)
  assert.equal((await local(file("att_aaaaaaaaaaaa"))).status, 404)
  console.log("PASS: daemon relays immutable files with exact bytes, MIME, filename and size, including empty and streamed transfers")

  const duplicate = { name: shot.name, body: Uint8Array.of(1) }
  const fresh = { name: "will-not-commit.txt", body: Uint8Array.of(2) }
  for (const request of [batch(fresh, duplicate), batch(duplicate, duplicate)]) {
    const error = await expectJson(local(attachments(artifact), request), 409)
    assert.deepEqual(error.error, { code: "attachment_name_conflict", name: shot.name })
  }
  await expectJson(local(attachments(artifact), batch({ ...fresh, name: "../data.bin" })), 400)
  for (const payload of ['[{"name":"wrong","size":1}]\n', '[{"name":"wrong","size":0}]\nX']) {
    await expectJson(local(attachments(artifact), document("POST", payload, attachmentType)), 400)
  }
  assert.equal((await expectJson(local(`/v1/artifacts/${artifact}`), 200)).attachments.length, 3)
  const unique = ["left.txt", "right.txt"]
  const racers = await Promise.all(unique.map(name => local(attachments(artifact), batch(fresh, { ...fresh, name }))))
  assert.deepEqual(racers.map(response => response.status).toSorted(), [201, 409])
  await Promise.all(racers.map(response => response.text()))
  const winner = unique[racers.findIndex(response => response.status === 201)]
  assert.deepEqual((await expectJson(local(`/v1/artifacts/${artifact}`), 200)).attachments
    .map((row: Attachment) => row.name).filter((name: string) => unique.includes(name)), [winner])
  const many = Array.from({ length: 65 }, (_, i) => ({ ...empty, name: `empty-${i}.txt` }))
  await expectJson(local(attachments(other), batch(...many)), 400)
  assert.equal((await expectJson(local(attachments(other), batch(...many.slice(0, 64))), 201)).attachments.length, 64)
  console.log("PASS: malformed and conflicting batches leave no partial writes; concurrent same-name uploads produce one winner")

  const html =
    `<picture><source srcset="data:image/png;base64,AAAA 1x, ./${encodeURIComponent(shot.name)}&#32;2x, empty.txt invalid"><img src="${encodeURIComponent(shot.name)}"></picture>` +
    '<a href="./data.bin?download=1#start">Data</a><img src="https://elsewhere.invalid/empty.txt">' +
    '<img src="../empty.txt"><script>const source = "empty.txt"</script><!-- <img src="empty.txt"> -->' +
    '<template><base href="https://elsewhere.invalid/"><img src="empty.txt"></template>' +
    '<picture><div><source srcset="empty.txt"></div></picture>'
  const markdown = `![Result][shot]\n\n[data](./data.bin)\n\n[shot]: <./${encodeURIComponent(shot.name)}>\n`
  const htmlId = await page(artifact, "HTML", html, "text/html")
  const markdownId = await page(artifact, "Markdown", markdown, "text/markdown")
  for (const id of [htmlId, markdownId]) {
    const meta = await expectJson(local(`/v1/pages/${id}`), 200)
    assert.deepEqual(meta.attachments.map((row: Attachment) => row.attachment_id).sort(),
      [shot.attachment_id, bytes.attachment_id].sort())
    assert.equal(meta.content, null)
  }
  const markup = await render({ operation: "render_markdown", reader: "", attachments: [[shot.name, "https://share.invalid/image"]] },
    markdown + '\n[unsafe](javascript&colon;alert%281%29)\n\n<img src="empty.txt" onerror="alert(1)">')
  assert.match(markup, /<img src="https:\/\/share\.invalid\/image"/)
  assert.match(markup, /&lt;img/)
  assert.doesNotMatch(markup, /href="javascript/i)
  const preview = await render({ operation: "render_html", reader: "https://reader.invalid", frame: true,
    attachments: [[shot.name, "https://share.invalid/image"], [data.name, "https://share.invalid/file"]] }, html)
  assert.match(preview, /srcset="data:image\/png;base64,AAAA 1x, https:\/\/share\.invalid\/image 2x, empty\.txt invalid"/)
  assert.match(preview, /href="https:\/\/share\.invalid\/file\?download=1#start"/)
  assert.match(preview, /spool-artifact-ready/)
  assert.match(preview, /src="\.\.\/empty\.txt"/)
  const escaped = await render({ operation: "references", media: "text/markdown" },
    '[Escaped](file\\&copy;.txt)\n\n[Entity][entity]\n\n[entity]: file&copy;.txt')
  assert.deepEqual(JSON.parse(escaped), ["file&copy;.txt", "file©.txt"])

  const base = await page(artifact, "Explicit external base",
    `<base href="https://elsewhere.invalid/"><img src="${encodeURIComponent(shot.name)}">`, "text/html")
  assert.deepEqual((await expectJson(local(`/v1/pages/${base}`), 200)).attachments, [])
  const late = await page(artifact, "Unbound", "![Future](future.png)", "text/markdown")
  const lateRoute = `/v1/pages/${late}`
  await stack.sql(`UPDATE artifact_pages SET share_token=gen_random_uuid() WHERE id='${late}'`)
  await expectJson(local(attachments(artifact), batch({ ...screenshot, name: "future.png" })), 201)
  const unbound = await expectJson(local(lateRoute), 200)
  assert.equal(unbound.has_public_link, true)
  assert.equal(unbound.content, "![Future](future.png)")
  assert.deepEqual(unbound.attachments, [])
  await expectJson(local(lateRoute, document("PATCH", JSON.stringify({ expected_revision: "1", title: "Still unbound" }), "application/json")), 200)
  assert.deepEqual((await expectJson(local(lateRoute), 200)).attachments, [])
  await expectJson(local(`${lateRoute}?expected_revision=2`, document("PUT", unbound.content, "text/markdown")), 200)
  assert.deepEqual((await expectJson(local(lateRoute), 200)).attachments.map((row: Attachment) => row.name), ["future.png"])
  await expectJson(local(`${lateRoute}/content?revision=1`), 409)
  console.log("PASS: compiled HTML/Markdown parser binds only artifact-local existing files; late upload and title changes leave a shared page's binding unchanged")

  const image = Uint8Array.of(71, 73, 70, 56, 57, 97, 0, 255, 128)
  const raster = await expectJson(local(`${lateRoute}?expected_revision=3`, document("PUT", image, "image/gif")), 200)
  assert.equal(raster.revision, "4")
  const rasterPage = await expectJson(local(lateRoute), 200)
  assert.equal(rasterPage.content, null)
  assert.deepEqual(rasterPage.attachments, [])
  const download = await local(`${lateRoute}/content?revision=4`)
  assert.equal(download.status, 200)
  assert.equal(download.headers.get("content-length"), String(image.length))
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), image)
  await expectJson(local(`${lateRoute}?expected_revision=4`, document("PUT", unbound.content, "text/markdown")), 200)
  const restored = await expectJson(local(lateRoute), 200)
  assert.deepEqual(restored.attachments.map((row: Attachment) => row.name), ["future.png"])
  const restoredContent = await local(`${lateRoute}/content?revision=5`)
  assert.equal(restoredContent.status, 200)
  assert.equal(await restoredContent.text(), unbound.content)
  console.log("PASS: replacing text with raster clears bindings and preserves exact bytes; replacing it with text rebuilds bindings")

  for (const text of ["small UTF-8 🌱", "large ".repeat(190_000)]) {
    const id = await page(artifact, text.length < 100 ? "Small raw" : "Large raw", text, "text/plain")
    const route = `/v1/pages/${id}/content?revision=1`
    const response = await local(route)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("content-type"), "application/octet-stream")
    assert.equal(response.headers.get("content-length"), String(Buffer.byteLength(text)))
    assert.equal(response.headers.get("content-disposition"), null)
    assert.equal(await response.text(), text)
    const direct = await send(route)
    assert.equal(direct.headers.get("spool-content-length"), String(Buffer.byteLength(text)))
    await direct.arrayBuffer()
  }
  console.log("PASS: daemon relays both small and streamed revision-checked raw pages with exact Content-Length")
} finally {
  if (daemon && daemon.exitCode === null) {
    daemon.kill()
    await daemon.exited
  }
  releaseSignals()
  try { await stack.down() } finally { await rm(root, { force: true, recursive: true }) }
}
