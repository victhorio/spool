import { expect, test, type APIRequestContext } from "@playwright/test"
import path from "node:path"

const sources: Record<string, { source_id: string; token: string }> = JSON.parse(process.env.SPOOL_WEB_FIXTURES!)
const screenshots = path.resolve(import.meta.dirname, "../../.local/web-artifacts")
const origin = new URL(process.env.SPOOL_WEB_URL!).origin
// 1×1 transparent PNG.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")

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

  await page.goto("/")
  await page.getByRole("link", { name: "Artifacts" }).click()
  await expect(page).toHaveURL("/artifacts")
  const list = page.getByRole("navigation", { name: "Artifact list" })
  await expect(list.getByRole("link")).toHaveText([/Raw notes/, /Quartz rollout plan/, /Latency chart/])
  await page.getByRole("textbox", { name: "Find an artifact" }).fill("QUARTZ ship")
  await expect(list.getByRole("link")).toHaveText([/Quartz rollout plan/])
  await list.getByRole("link", { name: /Quartz rollout plan/ }).click()
  await expect(page).toHaveURL(`/artifacts/${plan}`)

  const article = page.getByRole("article", { name: "Artifact" })
  await expect(article.getByRole("heading", { name: "Rollout", exact: true })).toBeVisible()
  await expect(article.getByRole("img", { name: "latency" })).toHaveAttribute("src", `/artifacts/${image}/content`)
  await expect.poll(() => article.getByRole("img", { name: "latency" }).evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
  await expect.poll(() => article.getByRole("img", { name: "remote" }).evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1)
  await expect(article.locator("script")).toHaveCount(0)
  expect(await page.evaluate(() => "spoolInjected" in window)).toBe(false)
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-markdown.png") })

  await page.goto(`/artifacts/${notes}`)
  await expect(page.locator(".artifact-text")).toHaveText("line one\n<b>not markup</b>")
  await page.goBack()
  await expect(page).toHaveURL(`/artifacts/${plan}`)
  await page.getByRole("link", { name: "Open session" }).click()
  await expect(page).toHaveURL("/sessions/ses_paged")
  await expect(page.getByRole("heading", { name: /^A long conversation/ })).toBeVisible()
})

test("HTML artifacts can load image artifacts and remote resources", async ({ page, request }) => {
  const image = await publish(request, "Probe image", "image/png", png)
  await page.route("https://cdn.example.com/**", (route) => route.request().url().endsWith(".js")
    ? route.fulfill({ contentType: "text/javascript", body: "window.cdnLoaded = true" })
    : route.fulfill({ contentType: "image/png", body: png }))
  const html = `<!doctype html><title>Probe</title><h1>Probe</h1><p id="result">waiting</p>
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
  await page.goto(`/artifacts/${probe}`)
  await expect(page.frameLocator("iframe.artifact-frame").locator("#result")).toHaveText("true true true")
  await page.screenshot({ path: path.join(screenshots, "spool-artifact-html.png") })

  await page.goto(`/artifacts/${probe}/content`)
  await expect(page.locator("#result")).toHaveText("true true true")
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
  expect(url).toMatch(/^http:\/\/localhost:\d+\/a\/[a-f0-9-]{36}$/)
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
    expect(imageURL).toMatch(new RegExp(`^${url}/image/${images[0]}/[A-Za-z0-9_-]{43}$`))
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

    await page.reload()
    await share.click()
    await expect(dialog.getByRole("link", { name: "Open link" })).toHaveAttribute("href", url)
    await dialog.getByRole("button", { name: "Revoke link" }).click()
    await dialog.getByRole("button", { name: "Keep link" }).click()
    await dialog.getByRole("button", { name: "Revoke link" }).click()
    await dialog.getByRole("button", { name: "Revoke link" }).click()
    await expect(dialog.getByText("Private", { exact: true })).toBeVisible()
    expect((await raw.reload())?.status()).toBe(404)
    expect((await guest.request.get(imageURL!)).status()).toBe(404)
  } finally {
    await guest.close()
  }
})
