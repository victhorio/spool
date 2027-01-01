import { expect, test as base, type Page } from "@playwright/test"
import { artifactFixtures } from "../../dev/artifact-fixtures"
import { artifactHref } from "../src/artifact"

const sources = JSON.parse(process.env.SPOOL_WEB_FIXTURES!) as Record<string, { token: string }>
const archive = artifactFixtures(process.env.SPOOL_INGEST_URL!, sources.laptop!.token)
const previewOrigin = process.env.SPOOL_WEB_PREVIEW_ORIGIN
const test = base.extend<{ fixtures: typeof archive }>({
  fixtures: async ({}, use) => {
    const published = new Map<string, Awaited<ReturnType<typeof archive.page>>>()
    async function track(result: ReturnType<typeof archive.page>) {
      const page = await result
      published.set(page.page_id, page)
      return page
    }
    try {
      await use({
        ...archive,
        page: (...args) => track(archive.page(...args)),
        replace: (...args) => track(archive.replace(...args)),
        async remove(page) {
          const result = await archive.remove(page)
          published.delete(page.page_id)
          return result
        },
      })
    } finally {
      // Later browser specs share the archive and expect no published fixtures from this spec.
      for (const page of published.values()) await archive.remove(page)
    }
  },
})

function visits(page: Page, artifact: string) {
  const writes: string[] = []
  page.on("request", request => {
    const path = new URL(request.url()).pathname
    if (request.method() === "POST" && path === `/api${artifactHref(artifact)}/open`) writes.push(path)
  })
  return writes
}

test("switching HTML pages retains live previews until the revision changes", async ({ page, fixtures }) => {
  test.skip(!previewOrigin, "Requires a preview origin")
  const id = await fixtures.create("Preview reuse")
  const first = await fixtures.page(id, "Alpha", "text/html", '<input><div style="height:3000px"></div>')
  const second = await fixtures.page(id, "Beta", "text/html", "<h1>Second</h1>")
  const third = await fixtures.page(id, "Gamma", "text/html", "<h1>Third</h1>")
  const alpha = page.getByRole("link", { name: "Alpha", exact: true })
  const beta = page.getByRole("link", { name: "Beta", exact: true })
  const gamma = page.getByRole("link", { name: "Gamma", exact: true })
  const frame = page.frameLocator("iframe:visible")
  const grants: string[] = []
  const frames: string[] = []
  page.on("request", request => {
    const url = new URL(request.url())
    if (url.pathname.endsWith("/preview")) grants.push(url.pathname)
    if (url.origin === previewOrigin && url.pathname.endsWith("/frame")) frames.push(url.pathname)
  })
  await page.goto(artifactHref(id, first.page_id))
  await frame.locator("input").fill("Kept")
  await frame.locator("body").evaluate(() => window.scrollTo(0, 420))
  const gate = Promise.withResolvers<void>()
  await page.route(`**/api${artifactHref(id, second.page_id)}/preview?*`, async route => {
    await gate.promise
    await route.continue()
  })
  try {
    await beta.click()
    await expect(beta).toHaveAttribute("aria-busy", "true")
    await expect(frame.locator("input")).toHaveValue("Kept")
  } finally {
    gate.resolve()
  }
  await expect(frame.getByRole("heading")).toHaveText("Second")
  await gamma.click()
  await expect(frame.getByRole("heading")).toHaveText("Third")
  for (const [tab, entry] of [[alpha, first], [beta, second], [gamma, third], [alpha, first]] as const) {
    const checked = page.waitForResponse(response => response.url().endsWith(`/pages/${entry.page_id}`))
    await tab.click()
    await checked
    await expect(tab).not.toHaveAttribute("aria-busy", "true")
  }
  await expect(frame.locator("input")).toHaveValue("Kept")
  expect(await frame.locator("body").evaluate(() => window.scrollY)).toBe(420)
  expect(grants).toHaveLength(3)
  expect(frames).toHaveLength(3)
  await fixtures.replace(second, "text/html", "<h1>Updated</h1>")
  const replacement = Promise.withResolvers<void>()
  await page.route(`**/api${artifactHref(id, second.page_id)}/preview?revision=2`, async route => {
    await replacement.promise
    await route.continue()
  })
  const share = page.getByRole("button", { name: "Share", exact: true })
  try {
    await beta.click()
    await expect(beta).toHaveAttribute("aria-busy", "true")
    await expect(frame.getByRole("heading")).toHaveText("Second")
    await expect(share).toHaveCount(0)
  } finally {
    replacement.resolve()
  }
  await expect(frame.getByRole("heading")).toHaveText("Updated")
  await expect(share).toBeVisible()
  await gamma.click()
  await expect(frame.getByRole("heading")).toHaveText("Third")
  await alpha.click()
  await expect(frame.locator("input")).toHaveValue("Kept")
  expect(grants).toHaveLength(4)
  expect(frames).toHaveLength(4)
})

test("inactive previews expire independently without interrupting the visible page", async ({ page, fixtures }) => {
  test.skip(!previewOrigin, "Requires a preview origin")
  const id = await fixtures.create("Independent preview lifetimes")
  for (const title of ["Alpha", "Beta", "Gamma"]) {
    await fixtures.page(id, title, "text/html", `<h1>${title}</h1>`)
  }
  await page.clock.install()
  await page.goto(artifactHref(id))
  const heading = page.frameLocator("iframe:visible").getByRole("heading")
  await expect(heading).toHaveText("Alpha")
  await page.clock.fastForward(5 * 60_000)
  for (const title of ["Beta", "Gamma"]) {
    await page.getByRole("link", { name: title, exact: true }).click()
    await expect(heading).toHaveText(title)
  }
  await page.clock.fastForward(10 * 60_000)
  await expect(page.locator('iframe[title="Alpha"]')).toHaveCount(0)
  await expect(page.locator('iframe[title="Beta"]')).toHaveCount(1)
  await page.clock.fastForward(5 * 60_000)
  await expect(page.locator("iframe")).toHaveCount(1)
  await expect(heading).toHaveText("Gamma")
})

test("a pending visit belongs to the artifact across page switches", async ({ page, fixtures }) => {
  const id = await fixtures.create("One visit")
  await fixtures.page(id, "Alpha", "text/plain", "First body")
  await fixtures.page(id, "Beta", "text/plain", "Second body")
  const writes = visits(page, id)
  const gate = Promise.withResolvers<void>()
  await page.route(`**/api${artifactHref(id)}/open`, async route => {
    await gate.promise
    await route.continue()
  })
  await page.clock.install()
  try {
    await page.goto(artifactHref(id))
    await expect.poll(() => writes.length).toBe(1)
    await page.getByRole("link", { name: "Beta", exact: true }).click()
    await expect(page.getByText("Second body")).toBeVisible()
    await page.clock.fastForward(1000)
    expect(writes).toHaveLength(1)
  } finally {
    gate.resolve()
  }
})

test("an expired artifact removes all live previews", async ({ page, fixtures }) => {
  test.skip(!previewOrigin, "Requires a preview origin")
  const id = await fixtures.create("Preview lifetime")
  await fixtures.page(id, "Alpha", "text/html", "<h1>First</h1>")
  await fixtures.page(id, "Beta", "text/html", "<h1>Second</h1>")
  await page.goto(artifactHref(id))
  const heading = page.frameLocator("iframe:visible").getByRole("heading")
  await expect(heading).toHaveText("First")
  await page.getByRole("link", { name: "Beta", exact: true }).click()
  await expect(heading).toHaveText("Second")
  await expect(page.locator("iframe")).toHaveCount(2)
  await page.route(`**/api${artifactHref(id)}`, async route => {
    const response = await route.fetch()
    const detail = await response.json()
    detail.artifact.expired_at = new Date().toISOString()
    detail.artifact.pages = []
    await route.fulfill({ response, json: detail })
  })
  await page.goBack()
  await expect(page.getByText("This artifact expired.")).toBeVisible()
  await expect(page.locator("iframe")).toHaveCount(0)
})

test("returning retries an unconfirmed frame and renews an old preview", async ({ page, fixtures }) => {
  test.skip(!previewOrigin, "Requires a preview origin")
  const id = await fixtures.create("Preview recovery")
  await fixtures.page(id, "Alpha", "text/html", "<h1>Recovered</h1>")
  await fixtures.page(id, "Beta", "text/plain", "Second body")
  await page.route(`${previewOrigin}/p/*/frame`, route => route.fulfill({
    status: 503, contentType: "text/html", body: "<h1>Temporary failure</h1>",
  }), { times: 1 })
  await page.clock.install()
  await page.goto(artifactHref(id))
  const heading = page.frameLocator("iframe:visible").getByRole("heading")
  await expect(heading).toHaveText("Temporary failure")
  const beta = page.getByRole("link", { name: "Beta", exact: true })
  const alpha = page.getByRole("link", { name: "Alpha", exact: true })
  await beta.click()
  await expect(page.getByText("Second body")).toBeVisible()
  await expect(page.locator("iframe")).toHaveCount(0)
  await alpha.click()
  await expect(heading).toHaveText("Recovered")
  const grant = await page.locator("iframe").getAttribute("src")
  await beta.click()
  await expect(page.getByText("Second body")).toBeVisible()
  await page.clock.fastForward(15 * 60_000)
  await expect(page.locator("iframe")).toHaveCount(0)
  await alpha.click()
  await expect(heading).toHaveText("Recovered")
  const renewed = await page.locator("iframe").getAttribute("src")
  expect(renewed).not.toBe(grant)

  await beta.click()
  await expect(page.getByText("Second body")).toBeVisible()
  // Simulate sleep: wall time advances without firing the scheduled timeout.
  await page.clock.setSystemTime(new Date(await page.evaluate(() => Date.now()) + 20 * 60_000))
  await expect(page.locator("iframe")).toHaveCount(1)
  await alpha.click()
  await expect(heading).toHaveText("Recovered")
  await expect(page.locator("iframe")).not.toHaveAttribute("src", renewed!)
})

test("a sibling and Back fetch current page summaries instead of using cached index revisions", async ({ page, fixtures }) => {
  const id = await fixtures.create("Changing sibling revisions")
  const first = await fixtures.page(id, "First", "text/plain", "Original first body")
  const second = await fixtures.page(id, "Second", "text/plain", "Original second body")
  const firstPath = artifactHref(id, first.page_id)
  const secondPath = artifactHref(id, second.page_id)
  const reads: string[] = []
  page.on("request", request => {
    const url = new URL(request.url())
    if (url.pathname === `${firstPath}/content` || url.pathname === `${secondPath}/content`) {
      reads.push(url.pathname + url.search)
    }
  })

  await page.goto(firstPath)
  await expect(page.getByText("Original first body")).toBeVisible()
  await fixtures.replace(second, "text/plain", "Fresh second body")
  await page.getByRole("link", { name: "Second", exact: true }).click()
  await expect(page).toHaveURL(secondPath)
  await expect(page.getByText("Fresh second body")).toBeVisible()

  await fixtures.replace(first, "text/plain", "Fresh first body")
  await page.goBack()
  await expect(page).toHaveURL(firstPath)
  await expect(page.getByText("Fresh first body")).toBeVisible()
  expect(reads).toEqual([`${firstPath}/content?revision=1`, `${secondPath}/content?revision=2`, `${firstPath}/content?revision=2`])
})

test("Back to the artifact root opens its new first page directly from the refreshed index", async ({ page, fixtures }) => {
  const id = await fixtures.create("Changing first surviving page")
  const first = await fixtures.page(id, "First", "text/plain", "Initial root body")
  await fixtures.page(id, "Second", "text/plain", "New root body")
  const root = artifactHref(id)
  const article = page.getByRole("article", { name: "Artifact" })
  const sibling = article.getByRole("link", { name: "Second", exact: true })
  const requests: string[] = []
  page.on("request", request => {
    const path = new URL(request.url()).pathname
    if (path.startsWith(`${root}/pages/`) || path.startsWith(`/api${root}/pages/`)) requests.push(path)
  })
  await page.goto(root)
  await expect(page.getByText("Initial root body")).toBeVisible()
  await sibling.focus()
  await sibling.press("Enter")
  await expect(page.getByText("New root body")).toBeVisible()
  await fixtures.remove(first)

  const release = Promise.withResolvers<void>()
  await page.route(`**/api${root}`, async route => {
    await release.promise
    await route.fulfill({ status: 503 })
  }, { times: 1 })
  requests.length = 0
  try {
    await page.goBack()
    await expect(page).toHaveURL(root)
    await expect(article.getByText("Initial root body")).toBeVisible()
    await expect(article.getByText("New root body")).toBeHidden()
    await expect(article.getByRole("link", { name: "Open in new tab" })).toHaveCount(0)
    await expect(article.getByRole("button", { name: "Share", exact: true })).toHaveCount(0)
    await expect(sibling).toBeFocused()
    await expect(sibling).not.toHaveAttribute("aria-current", "page")
  } finally {
    release.resolve()
  }
  await expect(article.getByRole("alert")).toContainText("Couldn’t load the archive.")
  await expect(sibling).toBeFocused()
  await article.getByRole("button", { name: "Try again" }).click()
  await expect(page.getByText("New root body")).toBeVisible()
  expect(requests).toEqual([])
})

test("direct page summary runs in parallel with the index, and continuation keeps the live frame", async ({ page, fixtures }) => {
  test.skip(!previewOrigin, "Requires a preview origin")
  const id = await fixtures.create("Direct page and index")
  for (let i = 1; i <= 16; i++) {
    await fixtures.page(id, `Part ${i}`, "text/plain", `Part ${i} body`)
  }
  const entry = await fixtures.page(id, "Direct report", "text/html", "<h1>Selected preview</h1>")
  const root = artifactHref(id)
  const direct = artifactHref(id, entry.page_id)
  const gate = Promise.withResolvers<void>()
  await page.route(`**/api${root}`, async route => {
    await gate.promise
    await route.continue()
  })
  const summary = page.waitForResponse(response => new URL(response.url()).pathname === `/api${direct}`)
  try {
    await page.goto(direct)
    expect((await summary).status()).toBe(200)
    await expect(page.getByText("Opening artifact…")).toBeVisible()
  } finally {
    gate.resolve()
  }
  const frame = page.frameLocator("iframe")
  const heading = frame.getByRole("heading", { name: "Selected preview" })
  await expect(heading).toBeVisible()
  await heading.evaluate(element => { element.dataset.kept = "yes" })

  const more = page.getByRole("navigation", { name: "Artifact pages" }).getByRole("button", { name: /^Load more pages/ })
  const continuation = Promise.withResolvers<void>()
  await page.route(`**/api${root}?cursor=*`, async route => {
    await continuation.promise
    await route.continue()
  })
  const next = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.pathname === `/api${root}` && url.searchParams.has("cursor")
  })
  const favorite = page.getByRole("article", { name: "Artifact" }).getByRole("button", { name: "Favorite Direct page and index" })
  try {
    await more.focus()
    await more.press("Enter")
    await expect(page.getByRole("button", { name: "Loading…" })).toBeFocused()
    await favorite.focus()
  } finally {
    continuation.resolve()
  }
  expect((await next).status()).toBe(200)
  await expect(more).toHaveCount(0)
  await expect(favorite).toBeFocused()
  await expect(heading).toHaveAttribute("data-kept", "yes")
})

test("the folder strip keeps the direct page current while its summary loads", async ({ page, fixtures }) => {
  await page.setViewportSize({ width: 320, height: 780 })
  const id = await fixtures.create("Release handoff for the verification team")
  await fixtures.page(id, "Overview of the release handoff", "text/plain", "Overview body")
  const directPage = await fixtures.page(id, "Verification notes and the rollback plan", "text/plain", "Current verification body")
  const direct = artifactHref(id, directPage.page_id)
  const gate = Promise.withResolvers<void>()
  await page.route(`**/api${direct}`, async route => {
    await gate.promise
    await route.continue()
  })
  const nav = page.getByRole("navigation", { name: "Artifact pages" })
  const selected = nav.getByRole("link", { name: directPage.title })
  let before
  try {
    await page.goto(direct)
    await expect(selected).toHaveAttribute("aria-busy", "true")
    await expect(nav.getByRole("link")).toHaveCount(2)
    await expect(selected).toHaveAttribute("aria-current", "page")
    await expect(selected).toHaveAttribute("href", direct)
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    before = await selected.boundingBox()
  } finally {
    gate.resolve()
  }
  await expect(page.getByText("Current verification body")).toBeVisible()
  await expect(nav.getByRole("link")).toHaveCount(2)
  await expect(selected).toHaveAttribute("aria-current", "page")
  expect(await selected.boundingBox()).toEqual(before)
})

test("HTML and SVG use pinned inert source when previews are disabled", async ({ page, fixtures }) => {
  test.skip(!!previewOrigin, "Requires a reader with previews disabled")
  const id = await fixtures.create("Inert sources")
  const contents = [
    { type: "text/html", text: "<h1>Source heading</h1><script>window.unexpected = true</script>" },
    { type: "image/svg+xml", text: '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>' },
  ]
  const grants: string[] = []
  page.on("request", request => {
    if (new URL(request.url()).pathname.endsWith("/preview")) grants.push(request.url())
  })
  for (const { type, text } of contents) {
    const entry = await fixtures.page(id, type, type, text)
    const direct = artifactHref(id, entry.page_id)
    const path = `${direct}/content?revision=${entry.revision}`
    const source = page.waitForResponse(response => response.url().endsWith(path))
    await page.goto(direct)
    expect((await source).headers()["content-type"]).toBe("text/plain; charset=utf-8")
    await expect(page.locator(".artifact-text")).toHaveText(text)
    await expect(page.locator("iframe, .artifact-image")).toHaveCount(0)
  }
  expect(grants).toEqual([])
})

test("a large page notice does not prove a visit", async ({ page, fixtures }) => {
  const id = await fixtures.create("Text beyond the inline limit")
  const entry = await fixtures.page(id, "Large text", "text/plain", "x".repeat(2 * 1024 * 1024 + 1))
  const direct = artifactHref(id, entry.page_id)
  const writes = visits(page, id)
  await page.clock.install()
  await page.goto(direct)
  const notice = page.getByText("This page is too large to show here.")
  await expect(notice).toBeVisible()
  await expect(notice.getByRole("link")).toHaveAttribute("href", `${direct}/content?revision=1`)
  await page.clock.fastForward(3000)
  expect(writes).toEqual([])
})

test("an unconfirmed preview can keep painting without proving a visit", async ({ page, fixtures }) => {
  test.skip(!previewOrigin, "Requires a preview origin")
  const id = await fixtures.create("Preview with a replacement document")
  const entry = await fixtures.page(id, "Replacement", "text/html", `<!doctype html><script>
    document.addEventListener("DOMContentLoaded", () => {
      document.open();
      document.write("<!doctype html><h1>Replacement content</h1>");
      document.close();
    });
    </script>`)
  const writes = visits(page, id)
  await page.clock.install()
  await page.goto(artifactHref(id, entry.page_id))
  const heading = page.frameLocator("iframe").getByRole("heading", { name: "Replacement content" })
  await expect(heading).toBeVisible()
  await page.clock.fastForward(3000)
  await expect(heading).toBeVisible()
  await expect(page.getByRole("alert")).toHaveCount(0)
  expect(writes).toEqual([])
})

test("a missing preview frame reports its real status and retries with a fresh grant", async ({ page, request, fixtures }) => {
  test.skip(!previewOrigin, "Requires a preview origin")
  const id = await fixtures.create("Replaced before preview")
  const entry = await fixtures.page(id, "Report", "text/html", "<h1>Old preview</h1>")
  const direct = artifactHref(id, entry.page_id)
  const writes = visits(page, id)
  await page.route(`${previewOrigin}/p/*/frame`, async route => {
    await fixtures.replace(entry, "text/html", "<h1>New preview</h1>")
    await route.continue()
  }, { times: 1 })
  const failed = page.waitForResponse(response => response.url().startsWith(`${previewOrigin}/p/`) && response.status() === 404)
  await page.goto(direct)
  const response = await failed
  expect(response.headers()["content-type"]).toBe("text/html; charset=utf-8")
  expect(response.headers()["cache-control"]).toBe("no-store")
  expect(response.headers()["content-security-policy"]).toContain("sandbox")
  const raw = await request.get(response.url().replace(/\/frame$/, ""))
  expect(raw.status()).toBe(404)
  expect(raw.headers()["content-type"]).toContain("application/json")
  await expect(page.getByRole("alert")).toContainText("Couldn’t load this page.")
  expect(writes).toEqual([])

  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.frameLocator("iframe").getByRole("heading", { name: "New preview" })).toBeVisible()
  await expect.poll(() => writes.length).toBe(1)
})
