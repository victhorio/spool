import assert from "node:assert/strict"
import { SQL } from "bun"
import { artifactFixtures } from "./artifact-fixtures"
import { waitFor } from "./command"
import type { LocalStack, Source } from "./stack"

export async function validatePackagedArtifactShare(stack: LocalStack, address: string, fixture: {
  ingress: string
  shareOrigin: string
  previewOrigin: string
  readerOrigin: string
  readerHeaders: Record<string, string>
  source: Source
  manifestPath: string
  artifact: string
  image: { attachmentId: string; bytes: Uint8Array }
}) {
  const { ingress, shareOrigin, previewOrigin, readerOrigin, readerHeaders, source, manifestPath, artifact, image } = fixture
  const publicHeaders = { host: new URL(shareOrigin).host }
  const previewHeaders = { host: new URL(previewOrigin).host }
  const archive = artifactFixtures(ingress, source.token)
  const library = "/artifacts?view=favorites"
  const session = "/sessions/0/39?view=timeline#top"
  const authored = '<!doctype html><p>Packaged share 雪</p><img src="./image.png">' +
    `<a href="${library}">Favorites</a><a href="/artifacts#top">Top of library</a>`
  const page = await archive.page(artifact, "Shared report", "text/html", authored)
  const [unbound] = await archive.upload(artifact, [
    { name: "private.txt", type: "text/plain", body: "Not referenced by the shared report." },
  ])
  assert(unbound)
  const pageControls = (id: string) => `/api/artifacts/${artifact}/pages/${id}`
  const controls = pageControls(page.page_id)
  const reader = (path: string, method: string, body?: object) => fetch(ingress + path, {
    method, body: body && JSON.stringify(body),
    headers: body ? { ...readerHeaders, "content-type": "application/json" } : readerHeaders,
    signal: stack.signal,
  })
  const get = (path: string, headers?: HeadersInit, signal = stack.signal) => fetch(ingress + path, { headers, signal })
  async function sharePage(path = controls) {
    const response = await reader(`${path}/share`, "PUT")
    assert.equal(response.status, 200, await response.clone().text())
    const { share } = await response.json() as { share: { token: string; url: string } }
    assert.equal(share.url, `${shareOrigin}/a/${share.token}`)
    return share.token
  }
  const token = await sharePage()
  const sharedPath = `/a/${token}`
  const publicImage = `${sharedPath}/attachments/${page.revision}/${image.attachmentId}`
  const publicPage = await get(sharedPath, publicHeaders)
  assert.equal(publicPage.status, 200, await publicPage.clone().text())
  assert.equal(publicPage.headers.get("cache-control"), "no-store")
  assert.equal(publicPage.headers.get("x-frame-options"), "DENY")
  assert.match(publicPage.headers.get("content-security-policy") ?? "", /^sandbox /)
  const publicHtml = await publicPage.text()
  assert(publicHtml.includes(`${shareOrigin}${publicImage}`))
  assert(publicHtml.includes(`href="${readerOrigin}${library}"`))
  assert(publicHtml.includes(`href="${readerOrigin}/artifacts#top"`))
  const embedded = await get(publicImage, publicHeaders)
  assert.equal(embedded.status, 200)
  assert.deepEqual(new Uint8Array(await embedded.arrayBuffer()), image.bytes)

  const markdown = await archive.page(artifact, "Shared Markdown", "text/markdown", `[Session](${session}) [Favorites](${library})`)
  const markdownControls = pageControls(markdown.page_id)
  const markdownToken = await sharePage(markdownControls)
  const sharedMarkdown = await get(`/a/${markdownToken}`, publicHeaders)
  assert.equal(sharedMarkdown.status, 200, await sharedMarkdown.clone().text())
  const markdownHtml = await sharedMarkdown.text()
  assert(markdownHtml.includes(`href="${readerOrigin}${session}"`))
  assert(markdownHtml.includes(`href="${readerOrigin}${library}"`))
  const privateMarkdown = await reader(`${markdownControls}/render?revision=${markdown.revision}`, "GET")
  assert.equal(privateMarkdown.status, 200, await privateMarkdown.clone().text())
  assert((await privateMarkdown.text()).includes(`href="${session}"`))
  const signedOutReader = await get(library)
  assert.equal(signedOutReader.status, 403)
  await signedOutReader.body?.cancel()
  assert.equal((await reader(`${markdownControls}/share`, "DELETE", { token: markdownToken })).status, 200)

  const grant = await reader(`${controls}/preview?revision=${page.revision}`, "POST")
  assert.equal(grant.status, 201, await grant.clone().text())
  const { url, expires_in } = await grant.json()
  const preview = new URL(url)
  const remaining = await stack.sql(`SELECT extract(epoch FROM expires_at-now()) FROM artifact_previews
    WHERE page_id='${page.page_id}' AND revision=${page.revision} ORDER BY expires_at DESC LIMIT 1`)
  assert(Number(remaining) <= expires_in && Number(remaining) > expires_in - 30)
  assert.equal(preview.origin, previewOrigin)
  assert(preview.pathname.endsWith("/frame"))
  const previewImage = preview.pathname.replace(/\/frame$/, `/attachments/${image.attachmentId}`)
  const expected404 = [
    ["/healthz", publicHeaders],
    [library, publicHeaders],
    ["/api/artifacts", { ...readerHeaders, ...publicHeaders }],
    ["/api/artifacts", { ...readerHeaders, ...previewHeaders }],
    [manifestPath, { ...publicHeaders, authorization: `Bearer ${source.token}` }],
    [manifestPath, { ...previewHeaders, authorization: `Bearer ${source.token}` }],
    [`/artifacts/${artifact}/attachments/${image.attachmentId}`, { ...readerHeaders, ...publicHeaders }],
    [`${sharedPath}/attachments/${page.revision}/${unbound.attachment_id}`, publicHeaders],
    [preview.pathname, publicHeaders],
    [sharedPath, previewHeaders],
    [sharedPath, {}],
  ] as const
  for (const [path, headers] of expected404) {
    const response = await get(path, headers)
    assert.equal(response.status, 404, path)
    await response.body?.cancel()
  }
  for (const headers of [publicHeaders, previewHeaders]) {
    const response = await fetch(`${ingress}/v1/artifacts/${artifact}/attachments`, {
      method: "POST", headers: { ...headers, authorization: `Bearer ${source.token}` }, signal: stack.signal,
    })
    assert.equal(response.status, 404)
    await response.body?.cancel()
  }

  // Only the share lookup blocks on this policy. A table lock would also
  // block private previews before the request reached its separate worker.
  await stack.sql(`CREATE FUNCTION hold_public_page() RETURNS boolean LANGUAGE plpgsql AS $$
    BEGIN
      IF current_query() LIKE '%FROM artifact_pages p WHERE p.share_token=$1::uuid%' THEN
        PERFORM pg_advisory_xact_lock(4602);
      END IF;
      RETURN true;
    END $$;
    ALTER TABLE artifact_pages ENABLE ROW LEVEL SECURITY;
    CREATE POLICY hold_public ON artifact_pages FOR SELECT TO export_reader USING (hold_public_page());`)
  const lock = new SQL(`postgres://spool:local-spool-only@${address}/spool`)
  const shareStatus = async (path: string) => {
    const response = await get(path, publicHeaders, AbortSignal.timeout(5000))
    await response.text()
    return response.status
  }
  try {
    const { pending } = await lock.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(4602)`
      const pending = shareStatus(sharedPath)
      void pending.catch(() => {})
      await waitFor("public share waiting on its fixture lock", async () => {
        const waiting = await stack.sql(`SELECT count(*) FROM pg_locks
          WHERE locktype='advisory' AND classid=0 AND objid=4602 AND NOT granted`)
        return waiting === "1" || undefined
      }, 3000, stack.signal)
      const signal = AbortSignal.timeout(1500)
      const [health, frame, attachment, manifest] = await Promise.all([
        get("/healthz", {}, signal),
        get(preview.pathname, previewHeaders, signal),
        get(previewImage, previewHeaders, signal),
        get(manifestPath, { authorization: `Bearer ${source.token}` }, signal),
      ])
      assert.deepEqual([health.status, frame.status, attachment.status, manifest.status], [200, 200, 200, 200])
      assert((frame.headers.get("content-security-policy") ?? "").includes(`frame-ancestors ${readerOrigin}`))
      assert((await frame.text()).includes(`${previewOrigin}${previewImage}`))
      assert.deepEqual(new Uint8Array(await attachment.arrayBuffer()), image.bytes)
      await Promise.all([health.text(), manifest.text()])
      return { pending }
    })
    assert.equal(await pending, 200)
  } finally {
    await lock.close()
    await stack.sql("DROP POLICY hold_public ON artifact_pages; ALTER TABLE artifact_pages DISABLE ROW LEVEL SECURITY; DROP FUNCTION hold_public_page();")
  }
  console.log("PASS a blocked public worker leaves packaged health, private previews and manifests responsive")

  const edited = await archive.replace(page, "text/html", authored.replace("Packaged share", "Revised share"))
  const revised = await get(sharedPath, publicHeaders)
  assert.equal(revised.status, 200)
  assert.match(await revised.text(), /Revised share/)
  assert.equal((await get(publicImage, publicHeaders)).status, 404)
  assert.equal((await get(preview.pathname, previewHeaders)).status, 404)
  const expiring = await reader(`${controls}/preview?revision=${edited.revision}`, "POST")
  assert.equal(expiring.status, 201, await expiring.clone().text())
  const expiringPath = new URL((await expiring.json()).url).pathname
  await stack.sql(`UPDATE artifact_previews SET expires_at=now() WHERE page_id='${page.page_id}' AND revision=${edited.revision}`)
  for (const path of [expiringPath, expiringPath.replace(/\/frame$/, `/attachments/${image.attachmentId}`)]) {
    assert.equal((await get(path, previewHeaders)).status, 404)
  }
  const revisedImage = `${sharedPath}/attachments/${edited.revision}/${image.attachmentId}`
  assert.equal((await get(revisedImage, publicHeaders)).status, 200)
  assert.equal((await reader(`${controls}/share`, "DELETE", { token })).status, 200)
  assert.equal((await get(sharedPath, publicHeaders)).status, 404)
  assert.equal((await get(revisedImage, publicHeaders)).status, 404)
  assert.notEqual(await sharePage(), token)
  const burst = await Promise.all(Array.from({ length: 96 }, () => shareStatus("/a/not-a-token")))
  assert(burst.includes(429), "ingress did not rate-limit the public burst")
  console.log("PASS packaged ingress rate-limits public reads; signed-out shares follow edits and revoke both page and attachment URLs")
}
