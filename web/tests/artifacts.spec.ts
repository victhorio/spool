import { expect, test, type APIRequestContext, type Page } from "@playwright/test"
import path from "node:path"
import { compactSession } from "./session"

const sources: Record<string, { source_id: string; token: string }> = JSON.parse(process.env.SPOOL_WEB_FIXTURES!)
const screenshots = path.resolve(import.meta.dirname, "../../.local/web-artifacts")
const origin = new URL(process.env.SPOOL_WEB_URL!).origin
const previewOrigin = process.env.SPOOL_WEB_PREVIEW_ORIGIN!
// 1×1 transparent PNG.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")

async function filterType(page: Page, name: string) {
  await page.getByRole("button", { name: "Filter by content type" }).click()
  await page.getByRole("option", { name, exact: true }).click()
}

async function publish(request: APIRequestContext, title: string, type: string, body: string | Buffer, session?: string) {
  const query = new URLSearchParams({ title, ...(session ? { session } : {}) })
  const response = await request.post(`/v1/artifacts?${query}`, {
    headers: { authorization: `Bearer ${sources.laptop!.token}`, "content-type": type },
    data: body,
  })
  expect(response.status()).toBe(201)
  return ((await response.json()) as { artifact: { id: string } }).artifact.id
}

test("artifacts are listed, searched and shown by type, with links to their sessions", async ({ page, request }) => {
  await page.route("https://example.com/x.png", (route) => route.fulfill({ contentType: "image/png", body: png }))
  const image = await publish(request, "Latency chart", "image/png", png)
  const plan = await publish(request, "Quartz rollout plan", "text/markdown",
    `# Rollout\n\nShip **quartz** first.\n\n![latency](${origin}/artifacts/${image})\n\n![remote](https://example.com/x.png)\n\n<script>window.spoolInjected = 1</script>`,
    "ses_paged")
  const notes = await publish(request, "Raw notes", "text/plain", "line one\n<b>not markup</b>")
  const standalone = await publish(request, "Standalone diagram", "image/png", png)
  const visits: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/open")) visits.push(new URL(request.url()).pathname)
  })

  await page.goto("/")
  await filterType(page, "All types")
  const list = page.getByRole("navigation", { name: "Artifact list" })
  await expect(list.getByRole("link")).toHaveText([/Standalone diagram/, /Raw notes/, /Quartz rollout plan/])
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
  await expect(list.getByRole("link")).toHaveText([/Standalone diagram/, /Latency chart/])
  await filterType(page, "All types")
  await expect(list.getByRole("link")).toHaveText([/Standalone diagram/, /Raw notes/, /Quartz rollout plan/])
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("Latency chart")
  await expect(list.getByRole("link")).toHaveText([/Latency chart/])
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("QUARTZ ship")
  await expect(list.getByRole("link")).toHaveText([/Quartz rollout plan/])
  await list.getByRole("link", { name: /Quartz rollout plan/ }).click()
  await expect(page).toHaveURL(`/artifacts/${plan}`)

  const article = page.getByRole("article", { name: "Artifact" })
  await expect(article.getByRole("heading", { name: "Rollout", exact: true })).toBeVisible()
  await expect(article.getByRole("img", { name: "latency" })).toHaveAttribute("src", `/artifacts/${image}/content`)
  await expect.poll(() => article.getByRole("img", { name: "latency" }).evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
  await expect.poll(() => article.getByRole("img", { name: "remote" }).evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
  await expect.poll(() => visits).toContain(`/api/artifacts/${plan}/open`)
  expect(visits).not.toContain(`/api/artifacts/${image}/open`)
  await expect(article.locator("script")).toHaveCount(0)
  expect(await page.evaluate(() => "spoolInjected" in window)).toBe(false)
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-markdown.png") })

  await page.goto(`/artifacts/${notes}`)
  await expect(page.locator(".artifact-text")).toHaveText("line one\n<b>not markup</b>")
  await page.goBack()
  await expect(page).toHaveURL(`/artifacts/${plan}`)
  const session = await compactSession(request, sources.laptop!.source_id, "ses_paged")
  const openSession = page.getByRole("link", { name: "Open session" })
  await expect(openSession).toHaveAttribute("href", `/sessions/${session}`)
  await openSession.click()
  await expect(page).toHaveURL(`/sessions/${session}`)
  await expect(page.getByRole("heading", { name: /^A long conversation/ })).toBeVisible()
})

test("content type filters the whole library and stays in effect across views and searches", async ({ page, request }) => {
  const older = await publish(request, "Tidal report", "text/html", "<h1>Morning</h1>")
  await publish(request, "Tidal notes", "text/plain", "Current")
  const newer = await publish(request, "Tidal forecast", "text/html", "<h1>Evening</h1>")
  await publish(request, "Tidal plan", "text/markdown", "# Plan")
  await publish(request, "Wind forecast", "text/html", "<h1>Wind</h1>")
  const favorite = `/api/artifacts/${older}/favorite`
  const link = `/api/artifacts/${newer}/share`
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
  const rows = list.getByRole("link")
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

test("HTML artifacts can load image artifacts and remote resources", async ({ page, request }) => {
  const image = await publish(request, "Probe image", "image/png", png)
  await page.route("https://cdn.example.com/**", (route) => route.request().url().endsWith(".js")
    ? route.fulfill({ contentType: "text/javascript", body: "window.cdnLoaded = true" })
    : route.fulfill({ contentType: "image/png", body: png }))
  const html = `<!doctype html><title>Probe</title><h1>Probe</h1><p id="result">waiting</p>
<a href="/sessions/ses_paged" target="_blank">Related session</a>
<img id="artifact" src="${origin}/artifacts/${image}/content" alt="">
<img id="remote" src="https://cdn.example.com/chart.png" alt="">
<script src="https://cdn.example.com/lib.js"></script>
<script>
  window.addEventListener("load", () => {
    const loaded = (id) => document.getElementById(id).naturalWidth === 1
    document.getElementById("result").textContent = [window.cdnLoaded, loaded("artifact"), loaded("remote")].join(" ")
  })
</script>`
  const probe = await publish(request, "Probe", "text/html", html)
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
  await expect(header.getByRole("link", { name: "Open in new tab" })).toHaveAttribute("href", `/artifacts/${probe}/content`)
  await header.getByRole("button", { name: "Artifact details" }).hover()
  await expect(page.getByRole("tooltip")).toContainText("HTML · laptop")
  await frame.hover()
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-html.png") })
  await page.frameLocator(".artifact-frame").locator("h1").click()
  await page.keyboard.press("b")
  await expect(page.getByRole("button", { name: "Hide artifacts" })).toBeVisible()
  await header.getByRole("link", { name: "Open in new tab" }).focus()
  await page.keyboard.press("b")
  await expect(page.getByRole("button", { name: "Show artifacts" })).toBeVisible()
  expect((await frame.boundingBox())?.width).toBe(1440)

  await page.goto(`/artifacts/${probe}/content`)
  expect(new URL(page.url()).origin).toBe(previewOrigin)
  await expect(page.locator("#result")).toHaveText("true true true")
  expect((await request.get(`${previewOrigin}/api/sessions`)).status()).toBe(404)
  expect((await request.put(`/v1/artifacts/${probe}?revision=1`, {
    headers: { authorization: `Bearer ${sources.laptop!.token}`, "content-type": "text/html" },
    data: "<h1>Updated</h1>",
  })).status()).toBe(200)
  expect((await request.get(preview.href)).status()).toBe(404)
})

test("raw SVG opens on the preview site", async ({ page, request }) => {
  const svg = await publish(request, "Diagram", "image/svg+xml",
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><title>Diagram</title></svg>')
  await page.goto(`/artifacts/${svg}`)
  const image = page.getByRole("img", { name: "Diagram" })
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(20)
  const raw = await page.goto(`/artifacts/${svg}/content`)
  expect(new URL(page.url()).origin).toBe(previewOrigin)
  expect(raw?.headers()["content-type"]).toContain("image/svg+xml")
  expect(raw?.headers()["content-security-policy"]).toContain("sandbox")
})

test("favorites work from the keyboard and remain independent of sharing on desktop and mobile", async ({ page, request }) => {
  const title = "Onboarding checklist"
  const id = await publish(request, title, "text/markdown", "# Welcome\n\nReview the walkthrough and launch notes.", "ses_paged")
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
  await expect(list.getByRole("link")).toHaveText([/Onboarding checklist/])
  await expect(page.getByText("Choose an artifact")).toBeVisible()
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("launch walkthrough")
  await expect(list.getByRole("link")).toHaveText([/Onboarding checklist/])
  await list.getByRole("link", { name: /Onboarding checklist/ }).click()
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

test("home lists recent HTML without opening anything, including on Back", async ({ page, request }) => {
  const id = await publish(request, "Home report", "text/html", "<h1>Report</h1>")
  await publish(request, "Home notes", "text/plain", "Notes")
  const details: string[] = []
  page.on("request", request => {
    if (request.url().includes("/api/artifacts/")) details.push(request.url())
  })
  await page.goto("/")
  const list = page.getByRole("navigation", { name: "Artifact list" })
  await expect(page.getByRole("button", { name: "Recent", exact: true })).toHaveAttribute("aria-pressed", "true")
  await expect(list.getByRole("link").first()).toHaveAttribute("href", `/artifacts/${id}`)
  await expect(page.getByText("Choose an artifact")).toBeVisible()
  expect(details).toEqual([])
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-home.png") })
  await list.getByRole("link").first().click()
  await expect(page.frameLocator("iframe").getByRole("heading")).toHaveText("Report")
  await page.goBack()
  await expect(page.getByText("Choose an artifact")).toBeVisible()
})

test("direct links use one list request and respect a filter chosen before metadata arrives", async ({ page, request }) => {
  const id = await publish(request, "Delayed notes", "text/plain", "Notes loaded")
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

test("retrying metadata replaces the HTML fallback with the linked artifact's default", async ({ page, request }) => {
  const id = await publish(request, "Retry notes", "text/plain", "Recovered notes")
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
  const id = await publish(request, title, "text/plain", "Open the library again.")
  const favoritePath = `/api/artifacts/${id}/favorite`
  const sharePath = `/api/artifacts/${id}/share`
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
  await expect(list.getByRole("link", { name: title })).toBeVisible()
  const { share } = await (await shared).json()
  expect((await request.delete(sharePath, { data: { token: share.token } })).ok()).toBe(true)
  expect((await request.put(favoritePath, { data: { favorite: false } })).status()).toBe(204)
})

test("fresh search and pagination update both stars after another reader changes a favorite", async ({ page, request }) => {
  const title = "Handoff fixture older report"
  const id = await publish(request, title, "text/plain", "Older report")
  await publish(request, "Handoff fixture newer report", "text/plain", "Newer report")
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
  await expect(list.getByRole("link")).toHaveText([/newer report/])
  await list.getByRole("button", { name: "Load more artifacts" }).click()
  await expect(rowStar).toHaveAttribute("aria-pressed", "false")
  await expect(detailStar).toHaveAttribute("aria-pressed", "false")

  expect((await request.put(`/api/artifacts/${id}/favorite`, { data: { favorite: true } })).status()).toBe(204)
  await search.fill(title)
  await expect(list.getByRole("link")).toHaveText([/older report/])
  await expect(rowStar).toHaveAttribute("aria-pressed", "true")
  await expect(detailStar).toHaveAttribute("aria-pressed", "true")
  await detailStar.click()
  await expect(rowStar).toHaveAttribute("aria-pressed", "false")
})

test("private reader records a successful visible visit and ignores raw, missing and expired content", async ({ page, request }) => {
  const title = "Visit tracking example"
  const id = await publish(request, title, "text/plain", "Track the reader visit.")
  const visits: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/open")) visits.push(new URL(request.url()).pathname)
  })
  await page.goto(`/artifacts/${id}/content`)
  await expect(page.getByText("Track the reader visit.")).toBeVisible()
  expect(visits).toEqual([])

  const contentRoute = `**/artifacts/${id}/content`
  await page.route(contentRoute, (route) => route.fulfill({ status: 503 }))
  await page.goto(`/artifacts/${id}`)
  await expect(page.getByRole("alert")).toContainText("Couldn’t load the archive.")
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
  const missing = await request.get("/artifacts/art_aaaaaaaaaaaa/content")
  expect(missing.status()).toBe(404)
})

test("a transient visit write retries in the visible reader without recording twice", async ({ page, request }) => {
  const id = await publish(request, "Visit retry example", "text/plain", "Retry this reader visit.")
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

test("a visit retry waits while hidden and is canceled when the reader changes artifacts", async ({ page, request }) => {
  const id = await publish(request, "Abandoned visit retry", "text/plain", "Leave before retrying.")
  const other = await publish(request, "Another artifact", "text/plain", "Keep reading here.")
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

test("share a report with its images and revoke all access through the link", async ({ page, request, browser }) => {
  const readerOrigin = process.env.SPOOL_WEB_READER_ORIGIN!
  const images = await Promise.all(Array.from({ length: 8 }, (_, n) => publish(request, `Report image ${n}`, "image/png", png)))
  const unrelated = await publish(request, "Unrelated image", "image/png", png)
  const screenshot = (image: string) => `${readerOrigin}/artifacts/${image}/content`
  const id = await publish(request, "Shared report", "text/html", `<!doctype html>
    <h1>Shared report</h1>
    <p id="result">Waiting</p>
    ${images.map((image, n) => `
      <a href="${screenshot(image)}" target="_blank"><img src="${screenshot(image)}" alt="Screenshot ${n}"></a>`).join("")}
    <picture>
      <source srcset="/artifacts/${images[0]}/content 1x, /artifacts/${images[0]}/content?density=2 2x">
      <img src="/artifacts/${images[1]}/content" alt="Responsive image">
    </picture>
    <a id="unrelated" href="${screenshot(unrelated)}">Unrelated image</a>
    <a id="other-origin" href="https://other.example/artifacts/${images[0]}/content">Other site</a>
    <script>
      try { localStorage.setItem("probe", "yes"); }
      catch { document.querySelector("#result").textContent = "Running in an isolated origin"; }
    </script>`)
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/artifacts/${id}`)
  const share = page.getByRole("button", { name: "Share", exact: true })
  const dialog = page.getByRole("dialog")
  await share.click()
  await expect(dialog.getByText("Private", { exact: true })).toBeVisible()
  await dialog.getByRole("button", { name: "Create public link" }).click()
  const copy = dialog.getByRole("button", { name: "Copy link" })
  await copy.locator(".share-url").click()
  await expect(copy.getByText("Copied", { exact: true })).toBeVisible()
  const url = await page.evaluate(() => navigator.clipboard.readText())
  expect(new URL(url).origin).toBe(process.env.SPOOL_WEB_SHARE_ORIGIN)
  expect(new URL(url).pathname).toMatch(/^\/a\/[a-f0-9-]{36}$/)
  await expect(dialog.getByRole("link", { name: "Open link" })).toHaveAttribute("href", url)
  await dialog.screenshot({ path: path.join(screenshots, "spool-artifact-share.png") })

  const guest = await browser.newContext({ extraHTTPHeaders: {} })
  try {
    const raw = await guest.newPage()
    const response = await raw.goto(url)
    expect(response?.status()).toBe(200)
    expect(response?.headers()["cache-control"]).toBe("no-store")
    await expect(raw.getByRole("heading", { name: "Shared report" })).toBeVisible()
    await expect(raw.locator("#result")).toHaveText("Running in an isolated origin")
    await expect.poll(() => raw.locator("img").evaluateAll((elements: HTMLImageElement[]) =>
      elements.filter((image) => image.naturalWidth === 1).length,
    )).toBe(9)
    const imageURL = await raw.getByRole("img", { name: "Screenshot 0", exact: true }).getAttribute("src")
    const imageLink = new URL(imageURL!)
    expect(imageLink.origin).toBe(new URL(url).origin)
    expect(imageLink.pathname).toMatch(new RegExp(`^${new URL(url).pathname}/image/${images[0]}/[A-Za-z0-9_-]{43}$`))
    await expect(raw.getByRole("link", { name: "Screenshot 0", exact: true })).toHaveAttribute("href", imageURL!)
    const opened = await guest.request.get(imageURL!)
    expect(opened.status()).toBe(200)
    expect(opened.headers()["cache-control"]).toBe("no-store")
    expect(await opened.body()).toEqual(png)
    const responsive = await raw.getByRole("img", { name: "Responsive image" }).evaluate((image: HTMLImageElement) => image.currentSrc)
    expect(responsive).toContain(`${url}/image/${images[0]}/`)
    await expect(raw.locator("#unrelated")).toHaveAttribute("href", screenshot(unrelated))
    await expect(raw.locator("#other-origin")).toHaveAttribute("href", `https://other.example/artifacts/${images[0]}/content`)
    expect((await guest.request.get(imageURL!.replace(images[0]!, unrelated))).status()).toBe(404)
    expect((await guest.request.get(`${new URL(url).origin}/artifacts/${images[0]}/content`)).status()).toBe(404)
    expect((await guest.request.get(`${new URL(url).origin}/api/artifacts/art_aaaaaaaaaaaa`)).status()).toBe(404)

    await dialog.getByRole("button", { name: "Close share dialog" }).click()
    await page.getByRole("button", { name: "Show artifacts" }).click()
    await page.getByRole("group", { name: "Artifact views" }).getByRole("button", { name: "Shared" }).click()
    await page.getByRole("textbox", { name: "Find an artifact" }).fill("report")
    await expect(page.getByRole("navigation", { name: "Artifact list" }).getByRole("link")).toHaveText([/Shared report/])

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
    expect((await guest.request.get(imageURL!)).status()).toBe(404)
  } finally {
    await guest.close()
  }
})

test("keyboard navigation follows the active list and the palette searches both sections", async ({ page, request }) => {
  const tenth = await publish(request, "Keyboard example 10", "text/plain", "Tenth document")
  for (let n = 9; n > 0; n--) await publish(request, `Keyboard example ${n}`, "text/plain", `Document ${n}`)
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
  await expect(sidebar.getByRole("navigation", { name: "Artifact list" }).getByRole("link")).toHaveCount(10)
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

test("section switches keep the current page painted until the next section is ready", async ({ page, request }) => {
  const id = await publish(request, "Switching example", "text/plain", "Initial document")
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
