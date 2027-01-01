import { expect, test, type Page } from "@playwright/test"
import path from "node:path"
import { artifactFixtures, png, seedArtifactWalkthrough } from "../../dev/artifact-fixtures"
import { artifactHref, attachmentHref } from "../src/artifact"
import { compactSession } from "./session"

const sources: Record<string, { source_id: string; token: string }> = JSON.parse(process.env.SPOOL_WEB_FIXTURES!)
const screenshots = path.resolve(import.meta.dirname, "../../.local/web-artifacts")
const origin = new URL(process.env.SPOOL_WEB_URL!).origin
const previewOrigin = process.env.SPOOL_WEB_PREVIEW_ORIGIN!
const fixtures = artifactFixtures(process.env.SPOOL_INGEST_URL!, sources.laptop!.token)
const listRows = (page: Page) => page.getByRole("navigation", { name: "Artifact list" }).locator("a.artifact-row")

async function filterType(page: Page, name: string) {
  await page.getByRole("button", { name: "Filter by content type" }).click()
  await page.getByRole("option", { name, exact: true }).click()
}

async function publishPage(title: string, type: string, body: string | Buffer<ArrayBuffer>, session?: string) {
  const id = await fixtures.create(title, session)
  const page = await fixtures.page(id, title, type, body)
  return { id, page, path: artifactHref(id, page.page_id) }
}

async function publish(title: string, type: string, body: string | Buffer<ArrayBuffer>, session?: string) {
  return (await publishPage(title, type, body, session)).id
}

test("artifacts group page and attachment matches and keep their session links", async ({ page, request }) => {
  await page.route("https://example.com/x.png", (route) => route.fulfill({ contentType: "image/png", body: png }))
  const plan = await fixtures.create("Quartz rollout plan", "ses_paged")
  const [image] = await fixtures.upload(plan, [{ name: "latency-chart.png", type: "image/png", body: png }])
  const rollout = await fixtures.page(plan, "Rollout", "text/markdown",
    "# Rollout\n\nShip **quartz** first.\n\n![latency](latency-chart.png)\n\n![remote](https://example.com/x.png)\n\n<script>window.spoolInjected = 1</script>")
  const notes = await publish("Raw notes", "text/plain", "line one\n<b>not markup</b>")
  const standalone = await publish("Standalone diagram", "image/png", png)
  const visits: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/open")) visits.push(new URL(request.url()).pathname)
  })

  await page.goto("/")
  await filterType(page, "All types")
  const list = page.getByRole("navigation", { name: "Artifact list" })
  await expect(listRows(page)).toHaveText([/Standalone diagram/, /Raw notes/, /Quartz rollout plan/])
  expect(await list.getByRole("link", { name: /Standalone diagram/ }).getAttribute("href")).toBe(`/artifacts/${standalone}`)
  const star = list.getByRole("button", { name: "Favorite Standalone diagram" })
  await star.focus()
  await star.press("Space")
  await expect(star).toHaveAttribute("aria-pressed", "true")
  await expect(star).toBeFocused()
  await star.press("Space")
  await expect(star).toHaveAttribute("aria-pressed", "false")
  await expect(star).toBeFocused()
  await filterType(page, "Images")
  await expect(listRows(page)).toHaveText([/Standalone diagram/])
  await filterType(page, "All types")
  await expect(listRows(page)).toHaveText([/Standalone diagram/, /Raw notes/, /Quartz rollout plan/])
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("latency chart")
  await expect(listRows(page)).toHaveText([/Quartz rollout plan/])
  const download = list.getByRole("link", { name: "latency-chart.png" })
  await expect(download).toHaveAttribute("href", attachmentHref(plan, image!.attachment_id))
  const saved = page.waitForEvent("download")
  await download.click()
  expect((await saved).suggestedFilename()).toBe(image!.name)
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("QUARTZ ship")
  await expect(listRows(page)).toHaveText([/Quartz rollout plan/])
  await list.getByRole("link", { name: "Rollout", exact: true }).click()
  const direct = artifactHref(plan, rollout.page_id)
  await expect(page).toHaveURL(direct)

  const article = page.getByRole("article", { name: "Artifact" })
  await expect(article.getByRole("heading", { name: "Rollout", exact: true })).toBeVisible()
  await expect(article.getByRole("img", { name: "latency" })).toHaveAttribute("src", attachmentHref(plan, image!.attachment_id))
  await expect.poll(() => article.getByRole("img", { name: "latency" }).evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
  await expect.poll(() => article.getByRole("img", { name: "remote" }).evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
  await expect.poll(() => visits).toContain(`/api/artifacts/${plan}/open`)
  await expect(article.getByRole("navigation", { name: "Artifact pages" })).toHaveCount(0)
  await expect(article.locator("script")).toHaveCount(0)
  expect(await page.evaluate(() => "spoolInjected" in window)).toBe(false)
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-markdown.png") })

  await page.goto(`/artifacts/${notes}`)
  await expect(page.locator(".artifact-text")).toHaveText("line one\n<b>not markup</b>")
  await page.goBack()
  await expect(page).toHaveURL(direct)
  const session = await compactSession(request, sources.laptop!.source_id, "ses_paged")
  const openSession = page.getByRole("link", { name: "Open session" })
  await expect(openSession).toHaveAttribute("href", `/sessions/${session}`)
  await openSession.click()
  await expect(page).toHaveURL(`/sessions/${session}`)
  await expect(page.getByRole("heading", { name: /^A long conversation/ })).toBeVisible()
})

test("content type filters the whole library and stays in effect across views and searches", async ({ page, request }) => {
  const older = await publish("Tidal report", "text/html", "<h1>Morning</h1>")
  await publish("Tidal notes", "text/plain", "Current")
  const newer = await publishPage("Tidal forecast", "text/html", "<h1>Evening</h1>")
  await publish("Tidal plan", "text/markdown", "# Plan")
  await publish("Wind forecast", "text/html", "<h1>Wind</h1>")
  const favorite = `/api/artifacts/${older}/favorite`
  const link = `/api${newer.path}/share`
  await expect(await request.put(favorite, { data: { favorite: true } })).toBeOK()
  const shared = await request.put(link)
  await expect(shared).toBeOK()
  const { share } = await shared.json()
  await page.route(/\/api\/artifacts\?/, route => {
    const url = new URL(route.request().url())
    if (url.searchParams.get("q") !== "Tidal") return route.continue()
    url.searchParams.set("limit", "1")
    return route.continue({ url: url.toString() })
  })
  await page.goto(`/artifacts/${older}`)
  const search = page.getByRole("textbox", { name: "Find an artifact" })
  const list = page.getByRole("navigation", { name: "Artifact list" })
  const rows = listRows(page)
  await expect(list.getByRole("link", { name: /Tidal report/ })).toBeVisible()
  await expect(list.getByRole("link", { name: /Tidal notes/ })).toHaveCount(0)
  await expect(search).toHaveAttribute("placeholder", "Search HTML")
  await search.fill("Tidal")
  await expect(rows).toHaveText([/Tidal forecast/])
  await list.getByRole("button", { name: "Load more artifacts" }).click()
  await expect(rows).toHaveText([/Tidal forecast/, /Tidal report/])
  await rows.first().click()
  await expect(page.frameLocator("iframe").getByRole("heading")).toHaveText("Evening")
  await expect(rows).toHaveText([/Tidal forecast/, /Tidal report/])
  await filterType(page, "Plain text")
  await expect(rows).toHaveText([/Tidal notes/])
  await filterType(page, "Markdown")
  await expect(rows).toHaveText([/Tidal plan/])
  await page.getByRole("button", { name: "Favorites", exact: true }).click()
  await expect(list.getByText("No matching artifacts.")).toBeVisible()
  await filterType(page, "HTML")
  await expect(rows).toHaveText([/Tidal report/])
  await page.getByRole("button", { name: "Shared", exact: true }).click()
  await expect(rows).toHaveText([/Tidal forecast/])
  await expect(page.frameLocator("iframe").getByRole("heading")).toHaveText("Evening")
  await filterType(page, "Images")
  await list.getByRole("button", { name: "Clear filters" }).click()
  await expect(search).toHaveValue("")
  await expect(search).toHaveAttribute("placeholder", "Search")
  await expect(rows).toHaveText([/Tidal forecast/])
  await expect(await request.put(favorite, { data: { favorite: false } })).toBeOK()
  await expect(await request.delete(link, { data: { token: share.token } })).toBeOK()
})

test("HTML previews can load bound attachments and remote resources", async ({ page, request }) => {
  const probe = await fixtures.create("Probe")
  await fixtures.upload(probe, [{ name: "probe.png", type: "image/png", body: png }])
  await page.route("https://cdn.example.com/**", (route) => route.request().url().endsWith(".js")
    ? route.fulfill({ contentType: "text/javascript", body: "window.cdnLoaded = true" })
    : route.fulfill({ contentType: "image/png", body: png }))
  const html = `<!doctype html><title>Probe</title><h1>Probe</h1><p id="result">waiting</p>
<a href="/sessions/ses_paged" target="_blank">Related session</a>
<a href="probe.png" aria-label="View image"><img id="artifact" src="probe.png" width="24" height="24" alt=""></a>
<a href="probe.png" download>Download image</a>
<img id="remote" src="https://cdn.example.com/chart.png" alt="">
<script src="https://cdn.example.com/lib.js"></script>
<script>
  window.addEventListener("load", () => {
    const loaded = (id) => document.getElementById(id).naturalWidth === 1
    document.getElementById("result").textContent = [window.cdnLoaded, loaded("artifact"), loaded("remote")].join(" ")
  })
</script>`
  const published = await fixtures.page(probe, "Probe", "text/html", html)
  const content = `${artifactHref(probe, published.page_id)}/content`
  const visit = page.waitForResponse(response => response.url().endsWith(`/api/artifacts/${probe}/open`) && response.status() === 204)
  await page.goto(`/artifacts/${probe}`)
  const frame = page.locator("iframe.artifact-frame")
  await expect(frame.contentFrame().locator("#result")).toHaveText("true true true")
  await expect(frame.contentFrame().getByRole("link", { name: "Related session" })).toHaveAttribute("href", `${origin}/sessions/ses_paged`)
  await visit
  const preview = new URL((await frame.getAttribute("src"))!)
  expect(preview.origin).toBe(previewOrigin)
  expect(preview.hostname).not.toBe(new URL(origin).hostname)
  const header = page.locator(".topbar")
  const bounds = await frame.boundingBox()
  const bar = await header.boundingBox()
  expect(bounds?.width).toBe(bar?.width)
  expect(bounds!.height).toBeGreaterThan(970)
  expect(bounds!.y).toBe(bar!.y + bar!.height)
  await expect(header.getByRole("link", { name: "Open in new tab" })).toHaveAttribute("href", content)
  await header.getByRole("button", { name: "Artifact details" }).click()
  await expect(header.getByText("HTML · laptop")).toBeVisible()
  await page.keyboard.press("Escape")
  await frame.hover()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-html.png") })
  await page.frameLocator(".artifact-frame").locator("h1").click()
  await page.keyboard.press("b")
  await expect(page.getByRole("button", { name: "Hide artifacts" })).toBeVisible()
  await header.getByRole("link", { name: "Open in new tab" }).focus()
  await page.keyboard.press("b")
  await expect(page.getByRole("button", { name: "Show artifacts" })).toBeVisible()
  expect((await frame.boundingBox())?.width).toBe(1440)

  const downloadLink = frame.contentFrame().getByRole("link", { name: "Download image" })
  const downloadResponse = await request.get((await downloadLink.getAttribute("href"))!)
  expect(downloadResponse.headers()["content-disposition"]).toMatch(/^attachment;/)
  expect(downloadResponse.headers()["content-security-policy"]).toBe(`sandbox; frame-ancestors ${origin}`)
  const imageDownload = page.waitForEvent("download", { timeout: 5000 })
  await downloadLink.click()
  expect((await imageDownload).suggestedFilename()).toBe("probe.png")
  const viewImage = frame.contentFrame().getByRole("link", { name: "View image" })
  const imageURL = (await viewImage.getAttribute("href"))!
  const imageFrame = page.waitForEvent("framenavigated", { predicate: frame => frame.url() === imageURL })
  await viewImage.click()
  await expect((await imageFrame).locator("img")).toHaveJSProperty("naturalWidth", 1)

  await page.goto(content)
  expect(new URL(page.url()).origin).toBe(previewOrigin)
  await expect(page.locator("#result")).toHaveText("true true true")
  const rawImage = page.getByRole("link", { name: "View image" })
  const rawImageURL = (await rawImage.getAttribute("href"))!
  await rawImage.click()
  await expect(page).toHaveURL(rawImageURL)
  await expect(page.locator("img")).toHaveJSProperty("naturalWidth", 1)
  expect((await request.get(`${previewOrigin}/api/sessions`)).status()).toBe(404)
  await fixtures.replace(published, "text/html", "<h1>Updated</h1>")
  expect((await request.get(preview.href)).status()).toBe(404)
  expect((await request.get(imageURL)).status()).toBe(404)
})

test("raw SVG opens on the preview site", async ({ page }) => {
  const svg = await publishPage("Diagram", "image/svg+xml",
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><title>Diagram</title></svg>')
  await page.goto(`/artifacts/${svg.id}`)
  const image = page.getByRole("img", { name: "Diagram" })
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(20)
  const raw = await page.goto(`${svg.path}/content`)
  expect(new URL(page.url()).origin).toBe(previewOrigin)
  expect(raw?.headers()["content-type"]).toContain("image/svg+xml")
  expect(raw?.headers()["content-security-policy"]).toContain("sandbox")
})

test("an HTML preview retries after its grant becomes stale before loading", async ({ page }) => {
  const { page: initial, path: direct } = await publishPage("Replace preview", "text/html", "<h1>Before the edit</h1>")
  const stale = page.waitForResponse(response => response.url().startsWith(`${previewOrigin}/p/`) &&
    response.url().endsWith("/frame") && response.status() === 404)
  await page.route(`${previewOrigin}/p/*/frame`, async route => {
    await fixtures.replace(initial, "text/html", "<h1>After the edit</h1>")
    await route.continue()
  }, { times: 1 })
  await page.goto(direct)
  await stale
  await expect(page.getByRole("alert")).toContainText("Couldn’t load this page.")
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.frameLocator(".artifact-frame").getByRole("heading", { name: "After the edit" })).toBeVisible()
})

test("sibling navigation keeps the library filter and the artifact root opens the current first page", async ({ page }) => {
  const id = await fixtures.create("Changing first page")
  const first = await fixtures.page(id, "First", "text/html", "<h1>First body</h1>")
  const second = await fixtures.page(id, "Second", "text/markdown", "# Second body")
  const root = artifactHref(id)
  const search = page.getByRole("textbox", { name: "Find an artifact" })
  await page.goto(root)
  await expect(page.frameLocator(".artifact-frame").getByRole("heading", { name: "First body" })).toBeVisible()
  await expect(search).toHaveAttribute("placeholder", "Search HTML")
  await page.getByRole("navigation", { name: "Artifact pages" }).getByRole("link", { name: "Second" }).click()
  await expect(page).toHaveURL(artifactHref(id, second.page_id))
  await expect(page.getByRole("heading", { name: "Second body" })).toBeVisible()
  await expect(search).toHaveAttribute("placeholder", "Search HTML")

  await fixtures.remove(first)
  await page.goBack()
  await expect(page).toHaveURL(root)
  await expect(page.getByRole("heading", { name: "Second body" })).toBeVisible()
  await expect(page.getByRole("navigation", { name: "Artifact pages" })).toHaveCount(0)
  await page.goto(artifactHref(id, first.page_id))
  await expect(page.getByRole("alert")).toContainText("This page is no longer in the artifact.")
})

test("favorites work from the keyboard and remain independent of sharing on desktop and mobile", async ({ page }) => {
  const title = "Onboarding checklist"
  const id = await publish(title, "text/markdown", "# Welcome\n\nReview the walkthrough and launch notes.", "ses_paged")
  await page.goto("/artifacts")
  await filterType(page, "All types")
  const list = page.getByRole("navigation", { name: "Artifact list" })
  const view = page.getByRole("group", { name: "Artifact views" })
  const favorite = (scope: ReturnType<typeof page.getByRole>) => scope.getByRole("button", { name: `Favorite ${title}`, exact: true })
  await expect(view.getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "true")
  await favorite(list).focus()
  await favorite(list).press("Space")
  await expect(favorite(list)).toHaveAttribute("aria-pressed", "true")
  await expect(favorite(list)).toBeFocused()
  await view.getByRole("button", { name: "Favorites" }).click()
  await expect(listRows(page)).toHaveText([/Onboarding checklist/])
  await expect(page.getByText("No artifact selected")).toBeVisible()
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("launch walkthrough")
  await expect(listRows(page)).toHaveText([/Onboarding checklist/])
  await listRows(page).click()
  await expect(page).toHaveURL(`/artifacts/${id}`)
  await expect(page.getByRole("heading", { name: "Welcome" })).toBeVisible()
  await expect(page.getByRole("heading", { name: title })).toHaveCount(1)
  const article = page.getByRole("article", { name: "Artifact" })
  await expect(favorite(article)).toHaveAttribute("aria-pressed", "true")
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("")
  await expect(favorite(list)).toHaveAttribute("aria-pressed", "true")
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-library-desktop.png") })
  await view.getByRole("button", { name: "Shared" }).click()
  await expect(list.getByRole("link", { name: /Onboarding checklist/ })).toHaveCount(0)
  await page.reload()
  await expect(favorite(article)).toHaveAttribute("aria-pressed", "true")

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole("button", { name: "Show artifacts" }).click()
  await view.getByRole("button", { name: "Favorites" }).click()
  await expect(favorite(list)).toHaveAttribute("aria-pressed", "true")
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-library-mobile.png") })
  await list.getByRole("link", { name: /Onboarding checklist/ }).click()
  await expect(list).toBeHidden()
  await favorite(article).click()
  await expect(favorite(article)).toHaveAttribute("aria-pressed", "false")
  await page.getByRole("button", { name: "Show artifacts" }).click()
  await expect(list.getByText("Star an artifact to keep it in Favorites.")).toBeVisible()
})

test("home lists recent HTML without opening anything, including on Back", async ({ page }) => {
  const id = await publish("Home report", "text/html", "<h1>Report</h1>")
  await publish("Home notes", "text/plain", "Notes")
  const details: string[] = []
  page.on("request", request => {
    if (request.url().includes("/api/artifacts/")) details.push(request.url())
  })
  await page.goto("/")
  const list = page.getByRole("navigation", { name: "Artifact list" })
  await expect(page.getByRole("button", { name: "Recent", exact: true })).toHaveAttribute("aria-pressed", "true")
  await expect(list.getByRole("link").first()).toHaveAttribute("href", `/artifacts/${id}`)
  await expect(page.getByText("No artifact selected")).toBeVisible()
  expect(details).toEqual([])
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-home.png") })
  await list.getByRole("link").first().click()
  await expect(page.frameLocator("iframe").getByRole("heading")).toHaveText("Report")
  await page.goBack()
  await expect(page.getByText("No artifact selected")).toBeVisible()
})

test("direct links use one list request and respect a filter chosen before metadata arrives", async ({ page }) => {
  const id = await publish("Delayed notes", "text/plain", "Notes loaded")
  const filters: (string | null)[] = []
  page.on("request", request => {
    const url = new URL(request.url())
    if (url.pathname === "/api/artifacts") filters.push(url.searchParams.get("kind"))
  })
  await page.goto(`/artifacts/${id}`)
  await expect(page.getByRole("link", { name: /Delayed notes/ })).toBeVisible()
  expect(filters).toEqual([null])
  const gate = Promise.withResolvers<void>()
  await page.route(`**/api/artifacts/${id}`, async route => {
    await gate.promise
    await route.continue()
  })
  await page.reload()
  await filterType(page, "Markdown")
  await expect(page.getByRole("navigation", { name: "Artifact list" })).toHaveAttribute("aria-busy", "false")
  gate.resolve()
  await expect(page.locator(".artifact-text")).toHaveText("Notes loaded")
  await expect(page.getByRole("textbox")).toHaveAttribute("placeholder", "Search Markdown")
  expect(filters).toEqual([null, "markdown"])
  await page.getByRole("link", { name: "Sessions", exact: true }).click()
  await expect(page.locator('.conversation[aria-busy="false"]')).toBeVisible()
  await page.goBack()
  await expect(page.locator(".artifact-text")).toHaveText("Notes loaded")
  await expect(page.getByRole("textbox")).toHaveAttribute("placeholder", "Search Markdown")
})

test("retrying metadata replaces the HTML fallback with the linked artifact's default", async ({ page }) => {
  const id = await publish("Retry notes", "text/plain", "Recovered notes")
  await page.route(`**/api/artifacts/${id}`, route => route.fulfill({ status: 503 }), { times: 1 })
  await page.goto(`/artifacts/${id}`)
  const list = page.getByRole("navigation", { name: "Artifact list" })
  await expect(page.getByRole("alert")).toContainText("Couldn’t load the archive")
  await expect(list).toHaveAttribute("aria-busy", "false")
  await expect(page.getByRole("textbox")).toHaveAttribute("placeholder", "Search HTML")
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.locator(".artifact-text")).toHaveText("Recovered notes")
  await expect(list.getByRole("link", { name: /Retry notes/ })).toBeVisible()
  await page.getByRole("link", { name: "Spool home" }).click()
  await expect(page.getByRole("textbox")).toHaveAttribute("placeholder", "Search HTML")
  await expect(list.getByRole("link", { name: /Retry notes/ })).toHaveCount(0)
})

test("favorite and share writes refresh a library reopened while the writes are pending", async ({ page, request }) => {
  const title = "Library write in flight"
  const { id, path } = await publishPage(title, "text/plain", "Open the library again.")
  const favoritePath = `/api/artifacts/${id}/favorite`
  const sharePath = `/api${path}/share`
  const favoriteWrite = Promise.withResolvers<void>()
  const shareWrite = Promise.withResolvers<void>()
  for (const [path, write] of [[favoritePath, favoriteWrite], [sharePath, shareWrite]] as const) {
    await page.route(`**${path}`, async route => {
      if (route.request().method() === "PUT") await write.promise
      await route.continue()
    })
  }
  await page.goto(`/artifacts/${id}`)
  const section = page.getByRole("navigation", { name: "Archive section" })
  const list = page.getByRole("navigation", { name: "Artifact list" })
  const artifact = page.getByRole("article", { name: "Artifact" })
  const star = artifact.getByRole("button", { name: `Favorite ${title}` })
  async function leaveAndReturn() {
    await section.getByRole("link", { name: "Sessions" }).click()
    await expect(page.getByRole("navigation", { name: "Sessions", exact: true })).toBeVisible()
    await page.goBack()
    await expect(artifact.getByRole("heading", { name: title })).toBeVisible()
  }

  await star.click()
  await leaveAndReturn()
  await expect(star).toHaveAttribute("aria-pressed", "false")
  await expect(star).toHaveAttribute("aria-disabled", "true")
  favoriteWrite.resolve()
  await expect(star).toHaveAttribute("aria-pressed", "true")
  await expect(list.getByRole("button", { name: `Favorite ${title}` })).toHaveAttribute("aria-pressed", "true")

  await page.getByRole("button", { name: "Shared", exact: true }).click()
  await artifact.getByRole("button", { name: "Share", exact: true }).click()
  await page.getByRole("button", { name: "Create public link" }).click()
  await page.getByRole("button", { name: "Close share dialog" }).click()
  await leaveAndReturn()
  await expect(list.getByRole("link", { name: title })).toHaveCount(0)
  const shared = page.waitForResponse(response => response.url().endsWith(sharePath) && response.request().method() === "PUT")
  shareWrite.resolve()
  await expect(listRows(page).filter({ hasText: title })).toBeVisible()
  const { share } = await (await shared).json()
  expect((await request.delete(sharePath, { data: { token: share.token } })).ok()).toBe(true)
  expect((await request.put(favoritePath, { data: { favorite: false } })).status()).toBe(204)
})

test("fresh search and pagination update both stars after another reader changes a favorite", async ({ page, request }) => {
  const title = "Handoff fixture older report"
  const id = await publish(title, "text/plain", "Older report")
  await publish("Handoff fixture newer report", "text/plain", "Newer report")
  await page.route(/\/api\/artifacts\?/, (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get("q") !== "Handoff fixture") return route.continue()
    url.searchParams.set("limit", "1")
    return route.continue({ url: url.toString() })
  })
  await page.goto(`/artifacts/${id}`)
  const list = page.getByRole("navigation", { name: "Artifact list" })
  const article = page.getByRole("article", { name: "Artifact" })
  const rowStar = list.getByRole("button", { name: `Favorite ${title}` })
  const detailStar = article.getByRole("button", { name: `Favorite ${title}` })
  const search = page.getByRole("textbox", { name: "Find an artifact" })

  await rowStar.click()
  await expect(detailStar).toHaveAttribute("aria-pressed", "true")
  expect((await request.put(`/api/artifacts/${id}/favorite`, { data: { favorite: false } })).status()).toBe(204)
  await search.fill("Handoff fixture")
  await expect(listRows(page)).toHaveText([/newer report/])
  await list.getByRole("button", { name: "Load more artifacts" }).click()
  await expect(rowStar).toHaveAttribute("aria-pressed", "false")
  await expect(detailStar).toHaveAttribute("aria-pressed", "false")

  expect((await request.put(`/api/artifacts/${id}/favorite`, { data: { favorite: true } })).status()).toBe(204)
  await search.fill(title)
  await expect(listRows(page)).toHaveText([/older report/])
  await expect(rowStar).toHaveAttribute("aria-pressed", "true")
  await expect(detailStar).toHaveAttribute("aria-pressed", "true")
  await detailStar.click()
  await expect(rowStar).toHaveAttribute("aria-pressed", "false")
})

test("private reader records a successful visible visit and ignores raw, missing and expired content", async ({ page, request }) => {
  const title = "Visit tracking example"
  const { id, path: direct } = await publishPage(title, "text/plain", "Track the reader visit.")
  const visits: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/open")) visits.push(new URL(request.url()).pathname)
  })
  await page.goto(`${direct}/content`)
  await expect(page.getByText("Track the reader visit.")).toBeVisible()
  expect(visits).toEqual([])

  const contentRoute = `**${direct}/content?*`
  await page.route(contentRoute, (route) => route.fulfill({ status: 503 }))
  await page.goto(`/artifacts/${id}`)
  await expect(page.getByRole("alert")).toContainText("Couldn’t load this page.")
  expect(visits).toEqual([])
  await page.unroute(contentRoute)

  expect((await request.put(`/api/artifacts/${id}/favorite`, { data: { favorite: true } })).status()).toBe(204)
  await page.addInitScript((path) => {
    if (location.pathname === path)
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
  }, `/artifacts/${id}`)
  await page.goto(`/artifacts/${id}`)
  await expect(page.getByRole("heading", { name: title })).toBeVisible()
  expect(visits).toEqual([])
  const recorded = page.waitForResponse((response) => response.url().endsWith(`/api/artifacts/${id}/open`))
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  expect((await recorded).status()).toBe(204)
  expect(visits).toEqual([`/api/artifacts/${id}/open`])
  expect((await request.put(`/api/artifacts/${id}/favorite`, { data: { favorite: false } })).status()).toBe(204)

  await page.goto("/artifacts/art_zzzzzzzzzzzz")
  await expect(page.getByRole("alert")).toContainText("This artifact is no longer in the archive.")
  await page.goto("/artifacts/art_aaaaaaaaaaaa")
  const article = page.getByRole("article", { name: "Artifact" })
  await expect(article.getByRole("heading", { name: "Expired planning notes" })).toBeVisible()
  await expect(article.getByRole("heading", { name: "This artifact expired." })).toBeVisible()
  await expect(article.getByText("laptop", { exact: true })).toBeVisible()
  const session = await compactSession(request, sources.laptop!.source_id, "ses_paged")
  await expect(article.getByRole("link", { name: "Open session" })).toHaveAttribute("href", `/sessions/${session}`)
  await expect(article.getByRole("link", { name: "Open in new tab" })).toHaveCount(0)
  await expect(article.getByRole("button")).toHaveCount(0)
  await expect(article.getByText("Removed payload")).toHaveCount(0)
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-expired.png") })
  expect(visits).toEqual([`/api/artifacts/${id}/open`])
  const missing = await request.get("/artifacts/art_aaaaaaaaaaaa/pages/page_aaaaaaaaaaaa/content")
  expect(missing.status()).toBe(404)
})

test("a transient visit write retries in the visible reader without recording twice", async ({ page }) => {
  const id = await publish("Visit retry example", "text/plain", "Retry this reader visit.")
  const path = `/api/artifacts/${id}/open`
  let writes = 0
  await page.clock.install()
  await page.route(`**${path}`, async (route) => {
    writes += 1
    if (writes === 1) return route.fulfill({ status: 503 })
    // A visibility event during a write must not send another one.
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
    return route.continue()
  })

  const recovered = page.waitForResponse((response) => response.url().endsWith(path) && response.status() === 204)
  await page.goto(`/artifacts/${id}`)
  await expect(page.getByRole("heading", { name: "Visit retry example" })).toBeVisible()
  await recovered
  expect(writes).toBe(2)
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
  await page.clock.fastForward(4000)
  expect(writes).toBe(2)
})

test("a visit retry waits while hidden and is canceled when the reader changes artifacts", async ({ page }) => {
  const id = await publish("Abandoned visit retry", "text/plain", "Leave before retrying.")
  const other = await publish("Another artifact", "text/plain", "Keep reading here.")
  const path = `/api/artifacts/${id}/open`
  let writes = 0
  await page.clock.install()
  await page.route(`**${path}`, async (route) => {
    writes += 1
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
      document.dispatchEvent(new Event("visibilitychange"))
    })
    return route.fulfill({ status: 503 })
  })
  const failed = page.waitForResponse((response) => response.url().endsWith(path) && response.status() === 503)
  await page.goto(`/artifacts/${id}`)
  await failed
  await page.clock.fastForward(4000)
  expect(writes).toBe(1)

  const list = page.getByRole("navigation", { name: "Artifact list" })
  await list.getByRole("link", { name: /Another artifact/ }).click()
  await expect(page).toHaveURL(`/artifacts/${other}`)
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await page.clock.fastForward(4000)
  expect(writes).toBe(1)
})

test("returning to a sibling waits for the current body before recording a visit", async ({ page }) => {
  const id = await fixtures.create("Sibling visit readiness")
  const first = await fixtures.page(id, "Alpha", "text/plain", "Loaded alpha")
  const second = await fixtures.page(id, "Beta", "text/plain", "Loaded beta")
  const direct = artifactHref(id, first.page_id)
  const beta = artifactHref(id, second.page_id)
  const release = Promise.withResolvers<void>()
  let visits = 0
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(`/api/artifacts/${id}/open`)) visits++
  })
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
  })
  await page.clock.install()
  await page.goto(direct)
  await expect(page.getByText("Loaded alpha")).toBeVisible()
  await page.route(`**/api${direct}`, async route => {
    await release.promise
    await route.continue()
  })
  try {
    await page.getByRole("link", { name: "Beta", exact: true }).click()
    await expect(page).toHaveURL(beta)
    await page.goBack()
    await expect(page).toHaveURL(direct)
    await expect(page.getByText("Loaded alpha")).toBeVisible()
    await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0)
    await expect(page.getByRole("link", { name: "Open in new tab" })).toHaveCount(0)
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
      document.dispatchEvent(new Event("visibilitychange"))
    })
    await page.clock.fastForward(100)
    expect(visits).toBe(0)
  } finally {
    release.resolve()
  }
  await expect(page.getByText("Loaded alpha")).toBeVisible()
  await expect.poll(() => visits).toBe(1)
})

test("HTML shares expose one live page and its bound attachments", async ({ page, request, browser }) => {
  const id = await fixtures.create("Shared report")
  const webp = Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAEAcQ0f/+BSKi/wEA", "base64")
  const [image, siblingFile, unbound] = await fixtures.upload(id, [
    { name: "result.png", type: "image/png", body: png },
    { name: "sibling-only.png", type: "image/png", body: png },
    { name: "unbound.png", type: "image/png", body: png },
  ])
  await fixtures.upload(id, [
    { name: "result.webp", type: "image/webp", body: webp },
    { name: "diagram.svg", type: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    { name: "mislabeled.webp", type: "image/webp", body: "<p>This is HTML.</p>" },
    { name: "truncated.png", type: "image/png", body: png.subarray(0, 33) },
    { name: "truncated.webp", type: "image/webp", body: webp.subarray(0, 20) },
  ])
  const other = await fixtures.create("Unrelated artifact")
  const [foreign] = await fixtures.upload(other, [{ name: image!.name, type: "image/png", body: png }])
  const sharedPage = await fixtures.page(id, "Summary", "text/html", `<!doctype html>
    <h1>Release summary</h1>
    <p id="result">Waiting</p>
    <a href="result.png"><img src="./result.png" width="24" height="24" alt="Screenshot"></a>
    <a download href="result.png?density=2#image">Download screenshot</a>
    <a href="result.webp">WebP screenshot</a>
    <a href="diagram.svg">Diagram</a>
    <a href="mislabeled.webp">Mislabeled image</a>
    <a href="truncated.png">Truncated PNG</a>
    <a href="truncated.webp">Truncated WebP</a>
    <picture>
      <source srcset="result.png 1x, result.png?density=2 2x">
      <img src="result.png" alt="Responsive image">
    </picture>
    <a id="late" href="late.png">Late attachment</a>
    <a id="other-origin" href="https://example.invalid/result.png">Other site</a>
    <script>
      try { localStorage.setItem("probe", "yes"); }
      catch { document.querySelector("#result").textContent = "Running in an isolated origin"; }
    </script>`)
  const direct = artifactHref(id, sharedPage.page_id)
  const shareEndpoint = `/api${direct}/share`
  const sibling = await fixtures.page(id, "Private notes", "text/markdown", "## Internal details\n\n![Private](sibling-only.png)")
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(direct)
  const share = page.getByRole("button", { name: "Share", exact: true })
  const dialog = page.getByRole("dialog")
  expect((await request.head(shareEndpoint)).status()).toBe(200)
  await share.click()
  await expect(dialog.getByText("Private", { exact: true })).toBeVisible()
  await dialog.getByRole("button", { name: "Create public link" }).click()
  const copy = dialog.getByRole("button", { name: "Copy link" })
  await copy.locator(".share-url").click()
  await expect(copy.getByText("Copied", { exact: true })).toBeVisible()
  const url = await page.evaluate(() => navigator.clipboard.readText())
  expect(new URL(url).origin).toBe(process.env.SPOOL_WEB_SHARE_ORIGIN)
  expect(new URL(url).pathname).toMatch(/^\/a\/[a-f0-9-]{36}$/)
  const existing = await (await request.put(shareEndpoint)).json()
  expect(existing.share.url).toBe(url)
  await expect(dialog.getByRole("link", { name: "Open link" })).toHaveAttribute("href", url)
  await dialog.screenshot({ path: path.join(screenshots, "spool-artifact-share.png") })

  const guest = await browser.newContext({ extraHTTPHeaders: {} })
  try {
    const raw = await guest.newPage()
    const later = await fixtures.page(id, "Added later", "text/plain", "Later private page")
    const response = await raw.goto(url)
    expect(response?.status()).toBe(200)
    expect(response?.headers()["cache-control"]).toBe("no-store")
    await expect(raw.getByRole("heading", { name: "Release summary" })).toBeVisible()
    await expect(raw.locator("#result")).toHaveText("Running in an isolated origin")
    await expect(raw.getByRole("navigation", { name: "Artifact pages" })).toHaveCount(0)
    await expect(raw.getByText(sibling.title)).toHaveCount(0)
    await expect(raw.getByText(later.title)).toHaveCount(0)
    await expect.poll(() => raw.locator("img").evaluateAll((elements: HTMLImageElement[]) =>
      elements.filter((image) => image.naturalWidth === 1).length,
    )).toBe(2)
    const imageURL = `${url}/attachments/${sharedPage.revision}/${image!.attachment_id}`
    await expect(raw.getByRole("img", { name: "Screenshot", exact: true })).toHaveAttribute("src", imageURL)
    await expect(raw.getByRole("link", { name: "Screenshot", exact: true })).toHaveAttribute("href", imageURL)
    const opened = await guest.request.get(imageURL)
    expect(opened.status()).toBe(200)
    expect(opened.headers()["cache-control"]).toBe("no-store")
    expect(opened.headers()["content-disposition"]).toBeUndefined()
    expect(opened.headers()["x-content-type-options"]).toBe("nosniff")
    expect(opened.headers()["content-security-policy"]).toBe("sandbox; frame-ancestors 'none'")
    expect(await opened.body()).toEqual(png)
    const responsive = await raw.getByRole("img", { name: "Responsive image" }).evaluate((image: HTMLImageElement) => image.currentSrc)
    expect(responsive).toContain(imageURL)
    const download = raw.getByRole("link", { name: "Download screenshot" })
    await expect(download).toHaveAttribute("href", `${imageURL}?download=1&density=2#image`)
    const saved = raw.waitForEvent("download")
    await download.click()
    expect((await saved).suggestedFilename()).toBe("result.png")
    for (const name of ["Diagram", "Mislabeled image", "Truncated PNG", "Truncated WebP"]) {
      const fileURL = (await raw.getByRole("link", { name, exact: true }).getAttribute("href"))!
      const file = await guest.request.get(fileURL)
      expect(file.status()).toBe(200)
      expect(file.headers()["content-disposition"]).toMatch(/^attachment;/)
    }
    for (const name of ["Screenshot", "WebP screenshot"]) {
      const link = raw.getByRole("link", { name, exact: true })
      const href = (await link.getAttribute("href"))!
      await link.click()
      await expect(raw).toHaveURL(href)
      await expect(raw.locator("img")).toHaveJSProperty("naturalWidth", 1)
      await raw.goto(url)
    }
    await expect(raw.locator("#other-origin")).toHaveAttribute("href", "https://example.invalid/result.png")
    for (const file of [siblingFile!, unbound!, foreign!]) {
      expect((await guest.request.get(imageURL.replace(image!.attachment_id, file.attachment_id))).status()).toBe(404)
    }
    await expect(raw.locator("#late")).toHaveAttribute("href", "late.png")
    const [late] = await fixtures.upload(id, [{ name: "late.png", type: "image/png", body: png }])
    expect((await raw.reload())?.status()).toBe(200)
    await expect(raw.locator("#late")).toHaveAttribute("href", "late.png")
    expect((await guest.request.get(imageURL)).status()).toBe(200)
    expect((await guest.request.get(imageURL.replace(image!.attachment_id, late!.attachment_id))).status()).toBe(404)
    const siblingPath = artifactHref(id, sibling.page_id)
    expect((await guest.request.get(new URL(siblingPath, url).href)).status()).toBe(404)
    expect((await guest.request.get(`${origin}${siblingPath}`)).status()).toBe(403)
    expect((await guest.request.get(`${origin}${attachmentHref(id, unbound!.attachment_id)}`)).status()).toBe(403)

    await dialog.getByRole("button", { name: "Close share dialog" }).click()
    await page.getByRole("button", { name: "Show artifacts" }).click()
    await page.getByRole("group", { name: "Artifact views" }).getByRole("button", { name: "Shared" }).click()
    await page.getByRole("textbox", { name: "Find an artifact" }).fill("report")
    await expect(listRows(page)).toHaveText([/Shared report/])

    const updated = await fixtures.replace(sharedPage, "text/html", '<h1>Updated release</h1><img src="result.png" alt="Result">')
    expect((await raw.reload())?.status()).toBe(200)
    await expect(raw.getByRole("heading", { name: "Updated release" })).toBeVisible()
    expect((await guest.request.get(imageURL)).status()).toBe(404)
    const currentAsset = `${url}/attachments/${updated.revision}/${image!.attachment_id}`
    expect((await guest.request.get(currentAsset)).status()).toBe(200)
    await page.reload()
    await share.click()
    await expect(dialog.getByRole("link", { name: "Open link" })).toHaveAttribute("href", url)
    await dialog.getByRole("button", { name: "Revoke link" }).click()
    const keep = dialog.getByRole("button", { name: "Keep link" })
    expect(await keep.evaluate(button => {
      const label = document.createRange()
      label.selectNodeContents(button)
      const { right, top, height } = label.getBoundingClientRect()
      return document.elementFromPoint(right - 1, top + height / 2) === button
    })).toBe(true)
    await keep.click()
    await dialog.getByRole("button", { name: "Revoke link" }).click()
    await dialog.getByRole("button", { name: "Revoke link" }).click()
    await expect(dialog.getByText("Private", { exact: true })).toBeVisible()
    expect((await raw.reload())?.status()).toBe(404)
    expect((await guest.request.get(currentAsset)).status()).toBe(404)

    const rotated = await (await request.put(shareEndpoint)).json()
    expect(rotated.share.url).not.toBe(url)
    await fixtures.remove(updated)
    expect((await guest.request.get(rotated.share.url)).status()).toBe(404)
    await page.goto(artifactHref(id))
    await expect(page.getByRole("heading", { name: "Internal details" })).toBeVisible()
  } finally {
    await guest.close()
  }
})

test("a Markdown share reads signed out, with an SVG and downloadable attachment", async ({ page, browser, request }) => {
  const seeded = await seedArtifactWalkthrough(fixtures)
  const [overview, checklist] = seeded.pages
  const artifact = seeded.artifact_id
  const overviewPath = artifactHref(artifact, overview!.page_id)
  const checklistPath = artifactHref(artifact, checklist!.page_id)

  await page.goto(artifactHref(artifact))
  const heading = page.frameLocator(".artifact-frame").getByRole("heading", { name: "Release walkthrough" })
  await expect(heading).toBeVisible()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-walkthrough-desktop.png") })
  const files = page.getByRole("button", { name: "Attachments" })
  await files.hover()
  await expect(page.getByRole("list", { name: "Attachments" })).toBeVisible()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-walkthrough-files.png") })
  await page.keyboard.press("Escape")
  const nav = page.getByRole("navigation", { name: "Artifact pages" })
  const overviewLink = nav.getByRole("link", { name: "Overview" })
  await expect(overviewLink).toHaveAttribute("aria-current", "page")
  await expect(overviewLink).toHaveAttribute("href", overviewPath)
  await nav.getByRole("link", { name: "Verification" }).focus()
  await nav.getByRole("link", { name: "Verification" }).press("Enter")
  await expect(page).toHaveURL(checklistPath)
  await expect(page.getByRole("heading", { name: "Verification", exact: true })).toBeVisible()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-walkthrough-verification.png") })
  await page.goBack()
  await expect(overviewLink).toHaveAttribute("aria-current", "page")
  await page.setViewportSize({ width: 320, height: 844 })
  await expect(heading).toBeVisible()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-walkthrough-mobile.png") })
  await files.click()
  await expect(page.getByRole("list", { name: "Attachments" })).toBeVisible()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-walkthrough-files-mobile.png") })

  const overviewShare = await (await request.put(`/api${overviewPath}/share`)).json()
  const checklistShare = await (await request.put(`/api${checklistPath}/share`)).json()
  const touch = await browser.newContext({
    viewport: { width: 320, height: 844 }, hasTouch: true,
    extraHTTPHeaders: { "cf-access-jwt-assertion": process.env.SPOOL_WEB_ACCESS! },
  })
  try {
    const mobile = await touch.newPage()
    await mobile.goto(`${origin}${checklistPath}`)
    await expect(mobile.getByRole("heading", { name: "Verification", exact: true })).toBeVisible()
    await mobile.screenshot({ path: path.join(screenshots, "spool-artifact-walkthrough-touch.png") })
    await mobile.getByRole("button", { name: "More actions" }).tap()
    await expect(mobile.locator(".artifact-metadata-page")).toHaveText("Verification")
    await mobile.screenshot({ path: path.join(screenshots, "spool-artifact-walkthrough-touch-details.png") })
  } finally {
    await touch.close()
  }
  const guest = await browser.newContext({ extraHTTPHeaders: {} })
  try {
    const raw = await guest.newPage()
    const response = await raw.goto(checklistShare.share.url)
    expect(response?.headers()["content-security-policy"]).toContain("script-src 'none'")
    await expect(raw.getByRole("heading", { name: "Verification" })).toBeVisible()
    await expect(raw.getByText("Release walkthrough")).toHaveCount(0)
    await expect.poll(() => raw.getByRole("img", { name: "Regional rollout" }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(240)
    const link = raw.getByRole("link", { name: "Download the checklist" })
    const downloaded = raw.waitForEvent("download")
    await link.click()
    expect((await downloaded).suggestedFilename()).toBe("checklist.txt")
    expect((await request.delete(`/api${checklistPath}/share`, { data: { token: checklistShare.share.token } })).status()).toBe(200)
    expect((await raw.reload())?.status()).toBe(404)
    expect((await raw.goto(overviewShare.share.url))?.status()).toBe(200)
  } finally {
    await guest.close()
  }
})

test("Markdown made only of link definitions can render an empty body", async ({ request }) => {
  const { path: direct } = await publishPage("Link definitions", "text/markdown", "[link]: https://example.invalid/\n")
  const rendered = await request.get(`/api${direct}/render?revision=1`)
  expect(rendered.status()).toBe(200)
  expect(await rendered.text()).toBe("")
})

test("the Shared library opens a shared page beyond the first slice without changing the artifact root", async ({ page, request }) => {
  const id = await fixtures.create("Bounded page navigation")
  const first = await fixtures.page(id, "Front page", "text/plain", "The first page")
  for (let number = 2; number <= 16; number++) {
    await fixtures.page(id, `Part ${number}`, "text/plain", `Payload ${number}`)
  }
  const next = await fixtures.page(id, "Next slice", "text/plain", "Pagination boundary")
  const last = await fixtures.page(id, "Direct link", "text/plain", "Direct to the last page")
  const direct = artifactHref(id, last.page_id)
  const shareEndpoint = `/api${direct}/share`
  const response = await request.put(shareEndpoint)
  await expect(response).toBeOK()
  const { share } = await response.json()
  await page.goto(artifactHref(id))
  await expect(page.getByText("The first page")).toBeVisible()
  await page.getByRole("button", { name: "Shared", exact: true }).click()
  const list = page.getByRole("navigation", { name: "Artifact list" })
  const main = list.getByRole("link", { name: "Bounded page navigation" })
  const shared = list.locator(`a[href="${direct}"]`)
  await expect(main).toHaveAttribute("href", artifactHref(id))
  await expect(shared).toHaveText(/Direct link.*Shared/)
  await shared.click()
  await expect(page).toHaveURL(direct)
  await expect(page.getByText("Direct to the last page")).toBeVisible()
  await page.getByRole("textbox", { name: "Find an artifact" }).fill(last.title)
  await expect(shared).toHaveCount(1)
  await expect(shared).toHaveAttribute("aria-current", "page")
  await expect(list.getByRole("list", { name: "Matches in Bounded page navigation" })).toContainText(last.title)
  const nav = page.getByRole("navigation", { name: "Artifact pages" })
  const current = nav.getByRole("link", { name: "Direct link" })
  await expect(current).toHaveAttribute("aria-current", "page")
  await expect(current.locator(".artifact-tab-index")).toHaveCount(0)
  await current.focus()
  await page.goBack()
  await expect(page).toHaveURL(artifactHref(id))
  await expect(page.getByText("The first page")).toBeVisible()
  await expect(current).toBeFocused()
  await expect(current).not.toHaveAttribute("aria-current", "page")
  await current.press("Enter")
  await expect(page.getByText("Direct to the last page")).toBeVisible()
  await expect(current).toBeFocused()
  await expect(nav.getByRole("link", { name: "Next slice" })).toHaveCount(0)
  const more = nav.getByRole("button", { name: "Load more pages and files" })
  await more.focus()
  await more.press("Enter")
  const loaded = nav.getByRole("link", { name: "Next slice" })
  await expect(loaded).toHaveAttribute("href", artifactHref(id, next.page_id))
  await expect(loaded).toBeFocused()
  await expect(current).toHaveCount(1)
  await expect(current.locator(".artifact-tab-index")).toHaveText("18")
  await fixtures.replace(first, "text/plain", "The updated first page")
  await page.route(`**${artifactHref(id, first.page_id)}/content?*`, route => route.fulfill({ status: 503 }), { times: 1 })
  await nav.getByRole("link", { name: first.title }).click()
  await expect(page).toHaveURL(artifactHref(id, first.page_id))
  await expect(page.getByRole("alert")).toContainText("Couldn’t load this page.")
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.getByText("The updated first page")).toBeVisible()
  await expect(loaded).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(direct)
  await expect(page.getByText("Direct to the last page")).toBeVisible()
  await expect(current).toHaveAttribute("aria-current", "page")
  expect((await request.delete(shareEndpoint, { data: { token: share.token } })).ok()).toBe(true)
})

test("the folder strip preserves direct sibling links and keyboard focus at narrow widths", async ({ page, context }) => {
  const id = await fixtures.create("Quarterly readiness report and cross-region release sign-off")
  const first = await fixtures.page(id, "Overview and deployment readiness", "text/html", "<h1>Overview body</h1>")
  const second = await fixtures.page(id, "Verification from the production readiness committee", "text/plain", "Verification body")
  const third = await fixtures.page(id, "Support handoff and transition milestones", "text/plain", "Support body")
  const direct = artifactHref(id, first.page_id)
  await page.setViewportSize({ width: 1920, height: 1050 })
  await page.goto(direct)
  await expect(page.frameLocator("iframe").getByRole("heading", { name: "Overview body" })).toBeVisible()
  const header = page.getByRole("article", { name: "Artifact" }).locator(".topbar")
  const nav = header.getByRole("navigation", { name: "Artifact pages" })
  await expect(nav.getByRole("link")).toHaveCount(3)
  await expect(header.getByRole("button", { name: "Attachments" })).toHaveCount(0)
  const current = nav.getByRole("link", { name: first.title })
  const sibling = nav.getByRole("link", { name: second.title, exact: true })
  await current.focus()
  const historySize = await page.evaluate(() => history.length)
  await current.press("Enter")
  expect(await page.evaluate(() => history.length)).toBe(historySize)
  const newTab = context.waitForEvent("page")
  await current.click({ modifiers: ["ControlOrMeta"] })
  const tab = await newTab
  await expect(tab).toHaveURL(direct)
  await tab.close()
  await current.focus()
  await page.setViewportSize({ width: 900, height: 900 })
  await expect(current).toBeFocused()
  await expect(current).toHaveAttribute("aria-current", "page")
  await expect(current).toHaveAttribute("href", direct)
  await page.keyboard.press("Tab")
  await expect(sibling).toBeFocused()
  await expect(page).toHaveURL(direct)

  await header.getByRole("link", { name: "Open in new tab" }).focus()
  await page.setViewportSize({ width: 320, height: 750 })
  await expect(header.getByRole("button", { name: "More actions" })).toBeFocused()
  await page.setViewportSize({ width: 900, height: 900 })
  await expect(header.getByRole("link", { name: "Open in new tab" })).toBeFocused()
  await page.setViewportSize({ width: 320, height: 750 })
  await expect(header.getByRole("button", { name: "More actions" })).toBeFocused()
  await expect(sibling).toHaveAttribute("href", artifactHref(id, second.page_id))
  expect((await nav.boundingBox())!.width).toBeLessThan(320)
  await sibling.focus()
  await expect(sibling).toBeFocused()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-long-tabs-mobile.png") })
  await sibling.press("Enter")
  await expect(page.getByText("Verification body")).toBeVisible()
  await expect(sibling).toBeFocused()
  await expect(sibling).toHaveAttribute("aria-current", "page")
  await page.goBack()
  await expect(page.frameLocator("iframe").getByRole("heading", { name: "Overview body" })).toBeVisible()
  await expect(current).toHaveAttribute("aria-current", "page")
  await header.getByRole("button", { name: "More actions" }).click()
  await expect(header.locator(".artifact-metadata-page")).toHaveText(first.title)
  await expect(header.locator(".artifact-metadata").getByText("Quarterly readiness report and cross-region release sign-off")).toBeVisible()
  const openContent = header.getByRole("link", { name: "Open in new tab" })
  await expect(openContent).toHaveAttribute("href", `${direct}/content`)
  await openContent.focus()
  await page.setViewportSize({ width: 900, height: 900 })
  await expect(openContent).toBeFocused()
  await current.focus()
  await page.setViewportSize({ width: 1920, height: 1050 })
  await expect(nav.getByRole("link", { name: third.title })).toBeVisible()
  await expect(current).toBeFocused()
})

test("a crowded folder reveals the link under the pointer and keeps it there as it opens", async ({ page }) => {
  const id = await fixtures.create("Migration field notes and regional reconciliation")
  const titles = [
    "Runbook", "Assign the run owner and backup", "SQL", "Snapshot the source index",
    "Measure the starting row counts", "Record the old queue checkpoint", "Sample records for a dry run",
    "Validate the first sample batch", "Check the duplicate handling rules", "Confirm the shadow index is reachable",
    "Pause the scheduled importer", "Start the first production-sized batch", "Watch timeouts and retries",
    "Check the import backlog", "Compare source and destination records", "Resume one downstream producer",
  ]
  const entries: Awaited<ReturnType<typeof fixtures.page>>[] = []
  for (const title of titles) entries.push(await fixtures.page(id, title, "text/plain", `${title} body`))
  const root = artifactHref(id)
  await page.setViewportSize({ width: 940, height: 580 })
  await page.goto(root)
  await expect(page.getByText("Runbook body")).toBeVisible()
  await page.getByRole("button", { name: "Hide artifacts" }).click()
  const nav = page.getByRole("navigation", { name: "Artifact pages" })
  const front = nav.locator('[data-wave="0"] a')
  await page.getByRole("button", { name: "Artifact details" }).hover()
  const settle = () => nav.evaluate(async element => {
    await Promise.allSettled(element.getAnimations({ subtree: true }).map(animation => animation.finished))
  })
  await settle()

  async function pointTo(index: number, click = false) {
    const entry = entries[index]!
    const href = artifactHref(id, entry.page_id)
    const link = nav.getByRole("link", { name: entry.title })
    const label = link.locator(".artifact-tab-index")
    await expect(label).toBeVisible()
    const box = (await label.boundingBox())!
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    const hit = () => page.evaluate(({ x, y }) =>
      document.elementFromPoint(x, y)?.closest("a")?.getAttribute("href"), { x, y })
    expect(await hit()).toBe(href)
    await page.mouse.move(x, y)
    if (click) await page.mouse.down()
    await expect(front).toHaveAttribute("href", href)
    await settle()
    expect(await hit()).toBe(href)
    await expect(page).toHaveURL(root)
    if (click) await page.mouse.up()
  }

  await pointTo(1)
  await pointTo(3)
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-crowded-16.png") })
  const short = nav.getByRole("link", { name: "SQL", exact: true }).locator(".artifact-tab-title")
  expect(await short.evaluate(label => label.scrollWidth <= label.clientWidth && getComputedStyle(label).opacity === "1")).toBe(true)
  const rail = (await nav.locator(".artifact-tab-rail").boundingBox())!
  // Sweep the real mouse in both directions while successive tabs are still moving.
  for (const direction of [1, -1]) {
    for (let step = 0; step <= 22; step++) {
      const offset = direction > 0 ? step : 22 - step
      await page.mouse.move(rail.x + 20 + offset * 12, rail.y + 30)
      const stable = await nav.evaluate((element, { x, y }) => {
        const preview = element.querySelector('[data-wave="0"] a')
        return !preview || preview === document.elementFromPoint(x, y)
      }, { x: rail.x + 20 + offset * 12, y: rail.y + 30 })
      expect(stable).toBe(true)
    }
  }
  await pointTo(1, true)
  await expect(page).toHaveURL(artifactHref(id, entries[1]!.page_id))
  await expect(page.getByText(`${entries[1]!.title} body`)).toBeVisible()
  const arrow = nav.getByRole("button", { name: "Scroll to later pages" })
  await arrow.focus()
  await expect(arrow).toBeFocused()
  await page.setViewportSize({ width: 1920, height: 750 })
  await expect(arrow).toHaveCount(0)
  await expect(nav.getByRole("link", { name: entries[1]!.title })).toBeFocused()
})

test("attachments allow hover travel over HTML, dismissal, and real downloads with repeated display names", async ({ page, browser }) => {
  const { id } = await publishPage("File handoff", "text/html", "<h1>Ready to hand off</h1>")
  await fixtures.page(id, "Checklist", "text/plain", "Handoff notes")
  const [text, image] = await fixtures.upload(id, [
    { name: "release.notes.txt", type: "text/plain", body: "Synthetic notes" },
    { name: "release.notes.png", type: "image/png", body: png },
    { name: "rollout-guide.txt", type: "text/plain", body: "Another attachment" },
    ...Array.from({ length: 15 }, (_, i) => ({
      name: `z-${String(i).padStart(2, "0")}.txt`,
      type: "text/plain",
      body: "Synthetic attachment",
    })),
  ])
  const frame = page.locator("iframe.artifact-frame")
  const previewHeading = frame.contentFrame().getByRole("heading", { name: "Ready to hand off" })
  const trigger = page.getByRole("button", { name: "Attachments" })
  const files = page.getByRole("list", { name: "Attachments" })
  await page.goto(artifactHref(id))
  await expect(previewHeading).toBeVisible()
  await expect(page.getByRole("navigation", { name: "Artifact pages" }).getByRole("link", { name: "Checklist" })).toBeVisible()
  const favorite = page.getByRole("article", { name: "Artifact" }).getByRole("button", { name: "Favorite File handoff" })
  await favorite.focus()
  const before = await frame.boundingBox()
  await trigger.hover()
  await expect(files).toBeVisible()
  await expect(favorite).toBeFocused()
  const last = files.getByRole("link", { name: "rollout-guide.txt" })
  const row = (await last.boundingBox())!
  await page.mouse.move(row.x + 30, row.y + row.height / 2, { steps: 8 })
  await expect(last).toBeVisible()
  expect(await frame.boundingBox()).toEqual(before)
  await expect(files.getByText("release.notes", { exact: true })).toHaveCount(2)
  const textLink = files.getByRole("link", { name: text!.name })
  const imageLink = files.getByRole("link", { name: image!.name })
  await expect(textLink).toHaveAttribute("href", attachmentHref(id, text!.attachment_id))
  await expect(imageLink).toHaveAttribute("href", attachmentHref(id, image!.attachment_id))
  const download = page.waitForEvent("download")
  await textLink.click()
  expect((await download).suggestedFilename()).toBe("release.notes.txt")
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await expect(files).toBeHidden()
  await trigger.press("Space")
  await expect(files).toBeVisible()
  await previewHeading.click()
  await expect(files).toBeHidden()

  await trigger.click()
  await expect(files).toBeVisible()
  await expect(files.getByRole("link")).toHaveCount(16)
  const filesPanel = page.locator(".artifact-files")
  const more = filesPanel.getByRole("button", { name: "Load more pages and files" })
  await page.route(`**/api${artifactHref(id)}?cursor=*`, route => route.fulfill({ status: 503 }), { times: 1 })
  await more.focus()
  await more.press("Enter")
  const retry = filesPanel.getByRole("button", { name: "Try again" })
  await expect(retry).toBeFocused()
  await expect(page.getByRole("alert")).toHaveText("Couldn’t load more.")
  await expect(filesPanel.getByText("Couldn’t load more.")).toBeVisible()
  await expect(page.getByRole("navigation", { name: "Artifact pages" }).getByRole("button", { name: "Try again" })).toHaveCount(1)
  await retry.press("Enter")
  await expect(files.getByRole("link")).toHaveCount(18)
  await expect(files.getByRole("link", { name: "z-13.txt" })).toBeFocused()
  await expect(files.getByRole("link", { name: "z-14.txt" })).toBeVisible()
  await page.getByRole("button", { name: "Share", exact: true }).click()
  await expect(page.getByRole("dialog")).toBeVisible()
  await expect(files).toBeHidden()

  const mobile = await browser.newContext({
    viewport: { width: 320, height: 740 }, hasTouch: true,
    extraHTTPHeaders: { "cf-access-jwt-assertion": process.env.SPOOL_WEB_ACCESS! },
  })
  try {
    const touch = await mobile.newPage()
    await touch.goto(`${origin}${artifactHref(id)}`)
    await touch.getByRole("navigation", { name: "Artifact pages" }).getByRole("link", { name: "Checklist" }).tap()
    await expect(touch.getByText("Handoff notes")).toBeVisible()
    const details = touch.getByRole("button", { name: "More actions" })
    await details.tap()
    await expect(touch.locator(".artifact-metadata strong")).toHaveText("File handoff")
    await expect(touch.locator(".artifact-metadata-page")).toHaveText("Checklist")
    await details.tap()
    const tap = touch.getByRole("button", { name: "Attachments" })
    const list = touch.getByRole("list", { name: "Attachments" })
    await tap.tap()
    await expect(list).toBeVisible()
    const bounds = (await list.boundingBox())!
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(320)
    await tap.tap()
    await expect(list).toBeHidden()
  } finally {
    await mobile.close()
  }
})

test("keyboard navigation follows the active list and the palette searches both sections", async ({ page }) => {
  const tenth = await publish("Keyboard example 10", "text/plain", "Tenth document")
  for (let n = 9; n > 0; n--) await publish(`Keyboard example ${n}`, "text/plain", `Document ${n}`)
  await page.goto("/")
  const view = page.getByRole("group", { name: "Artifact views" })
  const sidebar = page.getByRole("complementary")
  const search = sidebar.getByRole("textbox")
  await filterType(page, "All types")
  await page.keyboard.press("h")
  await expect(view.getByRole("button", { name: "Shared" })).toHaveAttribute("aria-pressed", "true")
  await page.keyboard.press("r")
  await expect(view.getByRole("button", { name: "Recent" })).toHaveAttribute("aria-pressed", "true")
  await page.keyboard.press("b")
  await expect(sidebar).toBeHidden()
  await page.keyboard.press("/")
  await expect(search).toBeFocused()
  await page.keyboard.type("fbs/a")
  await expect(search).toHaveValue("fbs/a")
  await search.fill("Keyboard example")
  await expect(listRows(page)).toHaveCount(10)
  await search.press("Escape")
  await page.keyboard.press("Shift+Digit0")
  await expect(page).toHaveURL(`/artifacts/${tenth}`)
  await expect(page.getByText("Tenth document")).toBeVisible()
  await page.keyboard.press("Shift+Digit1")
  await expect(page.getByText("Document 1", { exact: true })).toBeVisible()
  await page.goBack()
  await expect(page.getByText("Tenth document")).toBeVisible()
  await page.keyboard.press("f")
  const picker = page.getByRole("combobox", { name: "Filter by content type" })
  await expect(picker).toBeFocused()
  await picker.fill("plain")
  await picker.press("Enter")
  await expect(search).toHaveValue("Keyboard example")
  await page.keyboard.press("f")
  await expect(page.getByRole("option", { selected: true })).toHaveText("Plain text")
  await picker.press("Escape")
  await expect(picker).toBeHidden()
  await page.keyboard.press("a")
  await expect(view.getByRole("button", { name: "Favorites" })).toHaveAttribute("aria-pressed", "true")

  await page.keyboard.press("Meta+k")
  const palette = page.getByRole("combobox", { name: "Jump to" })
  const selected = page.getByRole("dialog").getByRole("option", { selected: true })
  await expect(palette).toBeFocused()
  await palette.press("ArrowDown")
  await expect(selected).toContainText("Recent")
  await palette.fill("Keyboard example 10")
  await expect(selected).toContainText("Keyboard example 10")
  await palette.fill("quieter session")
  await expect(selected).toContainText("A quieter session browser")
  await palette.press("Enter")
  await expect(page.getByRole("heading", { name: "A quieter session browser" })).toBeVisible()
  await page.keyboard.press("a")
  await expect(page).toHaveURL("/artifacts?view=favorites")
  await expect(view.getByRole("button", { name: "Favorites" })).toHaveAttribute("aria-pressed", "true")
  await page.keyboard.press("s")
  const first = sidebar.getByRole("navigation", { name: "Sessions" }).getByRole("link").first()
  await expect(first).toBeVisible()
  const href = await first.getAttribute("href")
  await page.keyboard.press("Shift+Digit1")
  await expect(page).toHaveURL(href!)
})

test("section switches keep the current page painted until the next section is ready", async ({ page }) => {
  const id = await publish("Switching example", "text/plain", "Initial document")
  await page.goto(`/artifacts/${id}`)
  await expect(page.getByText("Initial document")).toBeVisible()
  const original = await page.evaluate(() => performance.timeOrigin)
  await page.route("**/api/sessions?*", async route => {
    const painted = await page.locator(".artifact-text").isVisible()
    await route.continue()
    expect(painted).toBe(true)
  }, { times: 1 })
  const section = page.getByRole("navigation", { name: "Archive section" })
  await section.getByRole("link", { name: "Sessions" }).click()
  const loaded = page.locator('.conversation[aria-busy="false"]')
  await expect(loaded).toBeVisible()
  const title = await page.locator(".topbar-title").innerText()
  await page.keyboard.press("Meta+k")
  const palette = page.getByRole("combobox", { name: "Jump to" })
  await expect(palette).toBeFocused()
  await page.goBack()
  await expect(palette).toBeHidden()
  await expect(page.getByText("Initial document")).toBeVisible()
  await page.goForward()
  await expect(loaded).toBeVisible()
  await expect(page.locator(".topbar-title")).toHaveText(title)
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(original)
})
