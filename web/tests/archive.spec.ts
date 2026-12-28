import { expect, test } from "@playwright/test"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { decodeExport, largeTranscript } from "../../dev/transcript-fixture"
import { projectMessage } from "../../transcript/projection"
import type { Transcript } from "../src/api"
import { envelope, fixtures, primaryMessages } from "./fixtures"
import { compactSession } from "./session"

const sources: Record<string, { source_id: string; token: string }> = JSON.parse(
  process.env.SPOOL_WEB_FIXTURES!,
)
const artifacts = path.resolve(import.meta.dirname, "../../.local/web-artifacts")
const selection = (source: string, session: string) =>
  `/sessions/${sources[source]!.source_id}/${session}`

test("browse, filter independent stores, deep-link and return with browser history", async ({
  page,
}) => {
  await page.goto("/?section=sessions")
  const sessions = page.getByRole("navigation", { name: "Sessions" }).getByRole("link")
  await expect(sessions).toHaveCount(6)
  const latest = await sessions.first().locator(".session-title").innerText()
  await expect(page.locator(".topbar-title")).toHaveText(latest)
  await page.screenshot({ path: path.join(artifacts, "spool-home.png") })
  await page.getByRole("textbox", { name: "Find a session" }).fill("quieter")
  await expect(page.getByRole("navigation", { name: "Sessions" }).getByRole("link")).toHaveCount(
    1,
  )
  await page.getByRole("link", { name: "A quieter session browser" }).click()
  await expect(
    page.getByRole("heading", { name: "A quieter session browser", exact: true }),
  ).toBeVisible()
  await page.goBack()
  await expect(page.locator(".topbar-title")).toHaveText(latest)
  await page.goForward()
  await expect(page.locator(".topbar-title")).toHaveText("A quieter session browser")
  await page.getByRole("textbox", { name: "Find a session" }).fill("")
  await page.getByRole("button", { name: "Filter by source" }).click()
  await page.getByRole("option", { name: "laptop", exact: true }).click()
  await expect(page.getByRole("link", { name: "A quieter session browser" })).toHaveCount(0)
  await page.getByRole("link", { name: "The same ID, another machine" }).click()
  await expect(
    page.getByText("This conversation belongs to the laptop source.", { exact: true }),
  ).toBeVisible()
  await page.goBack()
  await expect(
    page.getByRole("heading", { name: "A quieter session browser", exact: true }),
  ).toBeVisible()
  await page.reload()
  await expect(
    page.getByRole("heading", { name: "A quieter session browser", exact: true }),
  ).toBeVisible()
})

test("compact citations open a linked message and legacy links resolve shared IDs", async ({
  page,
  request,
}) => {
  const paged = await compactSession(request, sources.laptop!.source_id, "ses_paged")
  // A legacy link to a message before the latest page still loads back to it.
  await page.goto(`${selection("laptop", "ses_paged")}#50`)
  await expect(page).toHaveURL(`${selection("laptop", "ses_paged")}#50`)
  const linked = page.locator('[id="50"]')
  await expect(linked).toBeInViewport()
  await expect(linked).toContainText("Conversation entry 049")
  await expect(linked).toContainClass("linked")
  await expect(page.locator("[data-message-id]")).toHaveCount(200)
  await page.screenshot({ path: path.join(artifacts, "spool-linked-message.png") })
  await page.locator('[id="48"]').hover()
  const citation = page.getByRole("link", { name: "Link to message 48" })
  const cited = `/sessions/${paged}?entry=long-47&revision=1`
  await expect(citation).toHaveAttribute("href", cited)
  await citation.click()
  await expect(page).toHaveURL(cited)
  await expect(page.locator('[id="48"]')).toContainClass("linked")
  await expect(linked).toHaveCount(1)
  await page.getByRole("button", { name: "Show later messages" }).click()
  await expect(page.locator('[id="100"]')).toHaveCount(1)

  // A legacy bare ID offers source-qualified choices and keeps its citation.
  const suffix = "?entry=other-answer&revision=1#4"
  await page.goto(`/sessions/ses_reader${suffix}`)
  await expect(page.getByRole("alert")).toContainText("More than one source")
  const candidates = page.getByRole("alert").getByRole("link")
  await expect(candidates).toHaveCount(2)
  const candidate = page.getByRole("link", { name: `${sources.laptop!.source_id}/ses_reader` })
  await expect(candidate).toHaveAttribute("href", selection("laptop", "ses_reader") + suffix)
  const origin = await page.evaluate(() => performance.timeOrigin)
  await candidate.click()
  await expect(page).toHaveURL(selection("laptop", "ses_reader") + suffix)
  await expect(
    page.getByText("This conversation belongs to the laptop source.", { exact: true }),
  ).toBeVisible()
  const message = page.locator('[data-message-id="other-answer"]')
  await expect(message).toHaveClass(/linked/)
  const list = page.getByRole("navigation", { name: "Sessions" })
  await expect(list.getByRole("link", { name: "The same ID, another machine" })).toHaveAttribute("aria-current", "page")
  await expect(list.getByRole("link", { name: "A quieter session browser" })).not.toHaveAttribute("aria-current")
  await page.goBack()
  await expect(candidate).toBeVisible()
  await page.goForward()
  await expect(message).toHaveClass(/linked/)
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin)
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await message.hover()
  await message.getByRole("button", { name: /Copy text of message/ }).click()
  await expect(message.getByRole("status")).toHaveText("Copied")
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("This conversation belongs to the laptop source.")
  await page.locator("summary").filter({ hasText: "2 commands" }).click()
  const second = page.locator('[data-message-id="other-second"]')
  await second.locator("summary").filter({ hasText: "shell" }).click()
  await expect(second.getByText("second result")).toBeVisible()
})

test("discover mid-turn speech, find scoped tool evidence and download its pinned transcript", async ({ page, request }) => {
  // With no pending deliveries, the presence poll holds the request for 25 seconds.
  test.setTimeout(60_000)
  const online = await page.request.post("/v1/delivery/poll", {
    headers: { authorization: `Bearer ${sources.studio!.token}` },
    data: { running: ["ses_reader"], starts_enabled: false, model_selection: true, outcomes: [] },
  })
  expect(online.ok()).toBe(true)
  const ref = await compactSession(request, sources.studio!.source_id, "ses_reader")
  const sessionPath = `/sessions/${ref}`
  const legacy = `${selection("studio", "ses_reader")}#5`
  await page.goto(legacy)
  const origin = await page.evaluate(() => performance.timeOrigin)
  const draft = page.getByRole("textbox", { name: "Message" })
  await draft.fill("Keep this draft while investigating.")
  const global = page.getByRole("textbox", { name: "Find a session" })
  await global.fill("Working tree clean")
  await expect(page.getByText("No matching sessions.")).toBeVisible()
  await global.fill("İstanbul")
  await expect(page.getByRole("link", { name: /A quieter session browser/ })).toBeVisible()
  await global.fill("Café 東京")
  const hit = page.getByRole("link", { name: /A quieter session browser/ })
  await expect(hit).toHaveAttribute("href", new RegExp(`^${sessionPath}\\?revision=1&passage=p\\.`))
  await hit.click()
  const cited = page.getByLabel("Cited passage")
  await expect(cited).toContainText("Café 東京")
  const short = await page.request.get(`/api/sessions?${new URLSearchParams({ q: "東京", source: sources.studio!.source_id })}`)
  expect(short.ok()).toBe(true)
  const shortHit = (await short.json()).sessions.find((session: { session_id: string }) => session.session_id === "ses_reader")
  expect(shortHit).toMatchObject({
    session: ref,
    hit: { passage: new URL(page.url()).searchParams.get("passage") },
  })
  await expect(page.locator(".linked").filter({ has: cited })).toBeVisible()
  await expect(page.locator('[data-message-id="message-response"]')).not.toHaveClass(/linked/)
  await expect(draft).toHaveValue("Keep this draft while investigating.")
  await page.goBack()
  await expect(page).toHaveURL(legacy)
  await expect(page.locator('[id="5"]')).toHaveClass(/linked/)
  await expect(draft).toHaveValue("Keep this draft while investigating.")
  await page.goForward()
  await expect(cited).toContainText("Café 東京")
  await expect(page.getByRole("link", { name: "Latest conversation" })).toHaveAttribute("href", sessionPath)
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin)
  await page.getByRole("button", { name: "Search this transcript" }).click()
  await page.getByRole("searchbox", { name: "Search text and tool evidence" }).fill("Working tree clean")
  const searchRequest = page.waitForRequest(request => new URL(request.url()).pathname === "/api/session-evidence")
  await page.getByRole("button", { name: "Find", exact: true }).click()
  expect(Object.fromEntries(new URL((await searchRequest).url()).searchParams)).toEqual({
    session: ref, revision: "1", q: "Working tree clean",
  })
  const evidence = page.getByRole("link", { name: /#3 .*Working tree clean/s })
  await expect(evidence).not.toContainText("state:")
  await expect(evidence).toHaveAttribute("href", new RegExp(`^${sessionPath}\\?revision=1&passage=p\\.`))
  const gate = Promise.withResolvers<void>()
  await page.route(`**/api/sessions/${ref}?**`, async route => {
    await gate.promise
    await route.continue()
  }, { times: 1 })
  await evidence.click()
  try {
    await expect(page.getByText("Opening conversation…")).toBeVisible()
    await expect(cited).toHaveCount(0)
    await expect(page.locator(".linked")).toHaveCount(0)
    await expect(draft).toHaveValue("Keep this draft while investigating.")
  } finally {
    gate.resolve()
  }
  const linked = page.locator('[data-message-id="message-preflight-1"]')
  await expect(linked).toHaveClass(/linked/)
  const tool = linked.locator("details.tool")
  await expect(tool).toHaveAttribute("open", "")
  await expect(tool.locator("summary")).toContainText("git diff --stat")
  await expect(tool).toContainText("Working tree clean.")
  const pinned = new URL(page.url())
  pinned.pathname = pinned.pathname.replace("/sessions/", "/api/sessions/")
  pinned.searchParams.set("view", "timeline")
  const canonical: Transcript = await (await page.request.get(pinned.href)).json()
  expect(await cited.textContent()).toBe(canonical.anchor_passage?.excerpt)
  await expect(draft).toHaveValue("Keep this draft while investigating.")
  await expect(global).toHaveValue("Café 東京")
  await page.getByRole("button", { name: "Search this transcript" }).click()
  await expect(evidence).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.locator('[data-message-id="message-response"]')).toHaveCount(1)
  const downloading = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download transcript" }).click()
  const download = await downloading
  const bytes = await readFile((await download.path())!)
  const footerStart = bytes.lastIndexOf(10, bytes.length - 2) + 1
  const footer = JSON.parse(bytes.subarray(footerStart).toString())
  expect(footer).toEqual({
    end: primaryMessages.length,
    sha256: createHash("sha256").update(bytes.subarray(0, footerStart)).digest("hex"),
  })
  const [header, ...rows] = decodeExport(bytes.subarray(0, footerStart).toString())
  expect(header).toMatchObject({ session: `${sources.studio!.source_id}/ses_reader`, revision: "1" })
  expect(rows.map(row => row.original)).toEqual(primaryMessages.map(message => JSON.stringify(message)))
  const timeOrigin = await page.evaluate(() => performance.timeOrigin)
  await page.keyboard.press("Meta+k")
  const jump = page.getByRole("combobox", { name: "Jump to" })
  await jump.fill("A quieter session browser")
  await page.getByRole("option", { name: /A quieter session browser/ }).click()
  await expect(jump).toBeHidden()
  await expect(draft).toHaveValue("Keep this draft while investigating.")
  await expect(global).toHaveValue("Café 東京")
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin)
  await page.route("**/api/transcript-export?**", route => route.fulfill({
    status: 200, contentType: "application/x-ndjson",
    body: bytes.subarray(0, footerStart).toString(),
  }))
  await page.getByRole("button", { name: "Download transcript" }).click()
  await expect(page.getByRole("alert")).toContainText("Couldn’t verify the transcript")
  // Make both copies writable without changing machine presence in other tests.
  const other = await compactSession(request, sources.laptop!.source_id, "ses_reader")
  await page.route(`**/api/sessions/${other}?**`, async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), status: "idle" } })
  })
  await global.fill(other)
  await page.getByRole("link", { name: "The same ID, another machine" }).click()
  await expect(page.getByRole("heading", { name: "The same ID, another machine" })).toBeVisible()
  await expect(draft).toHaveValue("")
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin)
  await page.goto(`${selection("studio", "ses_reader")}?entry=message-response&revision=99`)
  await expect(page.getByRole("alert")).toContainText("This session changed")
  await expect(page.locator("[data-message-id]")).toHaveCount(0)
  await page.getByRole("button", { name: "Reload session" }).click()
  await expect(page.getByRole("heading", { name: "A quieter session browser" })).toBeVisible()
})

test("a partless shell hit opens its archived output", async ({ page, request }) => {
  const ref = await compactSession(request, sources.laptop!.source_id, "ses_errors")
  await page.goto(selection("laptop", "ses_errors"))
  await page.getByRole("button", { name: "Search this transcript" }).click()
  await page.getByRole("searchbox", { name: "Search text and tool evidence" }).fill("truncated")
  await page.getByRole("button", { name: "Find", exact: true }).click()
  const hit = page.getByRole("link", { name: /#3 .*truncated/s })
  await expect(hit).toHaveAttribute("href", new RegExp(`^/sessions/${ref}\\?revision=1&passage=p\\.`))
  await hit.click()
  const evidence = page.locator('[data-message-id="shell"] details')
  await expect(evidence).toHaveAttribute("open", "")
  await expect(evidence).toContainText("hello")
})

test("read replies and expand grouped activity, tool results and compaction", async ({
  page,
  request,
}) => {
  const details: URL[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.pathname === "/api/message-detail") details.push(url)
  })
  const opened = page.waitForResponse((response) =>
    response.url().includes("/api/sessions/") && response.url().endsWith("?view=timeline"),
  )
  await page.goto(selection("studio", "ses_reader"))
  await expect(page.getByRole("heading", { name: "Keep the conversation in focus" })).toBeVisible()
  await expect(page.getByText("One more thing: Café 東京. 🚀", { exact: true })).toBeVisible()
  const projected = await (await opened).body()
  const raw = await request.get(selection("studio", "ses_reader").replace("/sessions/", "/api/sessions/"))
  expect(projected.length).toBeLessThan((await raw.body()).length / 10)
  expect(projected.toString()).not.toMatch(/Synthetic output|Working tree clean|Keep the reading experience simple/)
  await expect(page.getByRole("group", { name: "Assistant · build" }).first()).toBeVisible()
  await expect(page.getByText("Keep the reading experience simple.", { exact: false })).toHaveCount(
    0,
  )
  await expect(page.getByText("test result: ok. 12 passed; 0 failed", { exact: true })).toHaveCount(
    0,
  )
  const activity = page.locator("details.activity")
  await expect(activity).toHaveCount(1)
  const summary = activity.locator(":scope > summary")
  await expect(summary).toContainText("3 commands, 1 read")
  await expect(activity.getByText("git status --short", { exact: true })).toBeHidden()
  expect(details).toHaveLength(0)
  await page.screenshot({ path: path.join(artifacts, "spool-conversation.png") })
  await summary.focus()
  await page.keyboard.press("Enter")
  await expect(activity.locator(".tool-preview").getByText("git status --short", { exact: true })).toBeVisible()
  await expect(activity.locator("details.tool[open]")).toHaveCount(0)
  await expect(activity.locator(".disclosure-body summary")).toHaveText([
    /shell/,
    /shell/,
    /Thinking/,
    /read/,
    /bash/,
  ])
  expect(details).toHaveLength(0)
  const thinking = page.locator("summary").filter({ hasText: /^Thinking$/ })
  await thinking.focus()
  await page.keyboard.press("Enter")
  await expect(
    page.getByText("Keep the reading experience simple.", { exact: false }),
  ).toBeVisible()
  expect(details.map((url) => Object.fromEntries(url.searchParams))).toEqual([
    { source: sources.studio!.source_id, session: "ses_reader", revision: "1", index: "4" },
  ])
  await page.locator("summary").filter({ hasText: "bash" }).click()
  await expect(page.getByText('"command": "cargo test --workspace"', { exact: false })).toBeVisible()
  await expect(
    page.getByText("test result: ok. 12 passed; 0 failed", { exact: true }),
  ).toBeVisible()
  expect(details).toHaveLength(1)
  await page.locator("summary").filter({ hasText: "Compacted" }).click()
  await expect(page.getByRole("heading", { name: "Where we left off" })).toBeVisible()
  await page.setViewportSize({ width: 1440, height: 1600 })
  await page.locator(".conversation-scroll").evaluate((element) => {
    element.scrollTop = 0
  })
  await page.screenshot({ path: path.join(artifacts, "spool-expanded.png") })

  await summary.click()
  await expect(activity).not.toHaveAttribute("open", "")
  await page.goto(`${selection("studio", "ses_reader")}#3`)
  await expect(page.locator('[id="3"]')).toBeInViewport()
  await expect(page.locator('[id="3"]')).toContainClass("linked")
  await expect(activity).toHaveAttribute("open", "")
  expect(details).toHaveLength(2)
  await page.goBack()
  await summary.click()
  await page.goForward()
  await expect(page.locator('[id="3"]')).toBeInViewport()
  await expect(activity).toHaveAttribute("open", "")
})

test("compact parent, fork and child links keep sessions on their source", async ({ page, request }) => {
  const studio = sources.studio!.source_id
  const [parentRef, childRef, otherRef] = await Promise.all([
    compactSession(request, studio, "ses_reader"),
    compactSession(request, studio, "ses_empty"),
    compactSession(request, sources.laptop!.source_id, "ses_reader"),
  ])
  expect(parentRef).not.toBe(otherRef)
  const parent = `/sessions/${parentRef}`
  const child = `/sessions/${childRef}`
  await page.goto(selection("studio", "ses_empty"))
  const list = page.getByRole("navigation", { name: "Sessions" })
  await expect(list.getByRole("link", { name: "A quieter session browser" })).toHaveAttribute("href", parent)
  await expect(list.getByRole("link", { name: "The same ID, another machine" })).toHaveAttribute("href", `/sessions/${otherRef}`)
  const info = page.getByRole("button", { name: "Session details" })
  await info.hover()
  const link = page.getByRole("link", { name: "Parent session" })
  await expect(link).toHaveAttribute("href", parent)
  await page.screenshot({ path: path.join(artifacts, "spool-parent-link.png") })
  await link.click()
  await expect(page).toHaveURL(parent)
  await expect(page.getByRole("heading", { name: "A quieter session browser" })).toBeVisible()
  await info.click()
  const children = page.getByRole("navigation", { name: "Related sessions" })
  await children.locator("summary").click()
  const childLink = children.getByRole("link", { name: "An empty session" })
  await expect(childLink).toHaveAttribute("href", child)
  await page.screenshot({ path: path.join(artifacts, "spool-children.png") })
  await childLink.click()
  await expect(page).toHaveURL(child)
  await expect(page.getByRole("heading", { name: "An empty session" })).toBeVisible()
  await page.goto(selection("studio", "ses_security"))
  await info.hover()
  const fork = page.getByRole("link", { name: "Forked from" })
  await expect(fork).toHaveAttribute("href", parent)
  await fork.click()
  await expect(page).toHaveURL(parent)
  await expect(page.getByRole("heading", { name: "A quieter session browser" })).toBeVisible()

  await page.goto(selection("laptop", "ses_errors"))
  await page.locator("summary").filter({ hasText: "Delegation reported completed" }).click()
  const recorded = page.getByRole("link", { name: "Referenced session" })
  await expect(recorded).toHaveAttribute("href", selection("laptop", "ses_reader"))
  await recorded.click()
  await expect(page.getByRole("heading", { name: "The same ID, another machine" })).toBeVisible()
  await expect(children).toHaveCount(0)
})

test("open at the end and page back in order, keeping the view in place", async ({ page }) => {
  await page.goto(selection("laptop", "ses_paged"))
  await expect(page.getByText("Conversation entry 202", { exact: true })).toBeInViewport()
  await expect(page.locator("[data-message-id]")).toHaveCount(100)
  await page.getByRole("button", { name: "Show earlier messages" }).click()
  await expect(page.locator("[data-message-id]")).toHaveCount(200)
  await expect(page.getByText("Conversation entry 103", { exact: true })).toBeInViewport()
  await page.getByRole("button", { name: "Show earlier messages" }).click()
  await expect(page.locator("[data-message-id]")).toHaveCount(203)
  await expect(page.locator('[id="1"]')).toContainText("Conversation entry 000")
  expect(await page.locator(".user-text").allTextContents()).toEqual(
    Array.from(
      { length: 203 },
      (_, index) => `Conversation entry ${String(index).padStart(3, "0")}`,
    ),
  )
  await expect(page.getByRole("button", { name: "Show earlier messages" })).toHaveCount(0)
})

test("an archive mutation between pages asks for a reload instead of mixing revisions", async ({
  page,
  request,
}) => {
  await page.goto(selection("laptop", "ses_paged"))
  await expect(page.locator("[data-message-id]")).toHaveCount(100)
  const fixture = fixtures.find((fixture) => fixture.id === "ses_paged")!
  const body = envelope(fixture, "1")
  body.info.title = "A long conversation, updated"
  const response = await request.post(
    `${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${fixture.id}/snapshot`,
    {
      headers: { authorization: `Bearer ${sources.laptop!.token}` },
      data: body,
    },
  )
  expect(response.status()).toBe(200)
  await page.getByRole("button", { name: "Show earlier messages" }).click()
  await expect(page.getByRole("alert")).toContainText("This session changed.")
  await expect(page.locator("[data-message-id]")).toHaveCount(100)
  await page.getByRole("button", { name: "Reload session" }).click()
  await expect(
    page.getByRole("heading", { name: "A long conversation, updated", exact: true }),
  ).toBeVisible()
})

test("archived markup, URLs and images cannot execute or make remote requests", async ({
  page,
}) => {
  const remote: string[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== new URL(process.env.SPOOL_WEB_URL!).origin)
      remote.push(request.url())
  })
  await page.goto(selection("studio", "ses_security"))
  await expect(page.getByText("After the markup. Café 東京.", { exact: false })).toBeVisible()
  expect(await page.evaluate(() => "spoolInjected" in window)).toBe(false)
  await expect(
    page.locator(".messages img, .messages script, .messages iframe, .messages [onerror]"),
  ).toHaveCount(0)
  await expect(page.locator('.messages a[href^="javascript:"]')).toHaveCount(0)
  await expect(page.getByRole("link", { name: "Safe documentation" })).toHaveAttribute(
    "href",
    "https://example.com/docs",
  )
  await page.getByRole("button", { name: "Inspect tracker.png" }).click()
  await expect(page.getByText('"url": "https://example.invalid/attachment.png"', { exact: false })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByText(/inline-fixture/)).toHaveCount(0)
  await page.getByRole("button", { name: "Inspect result.png" }).click()
  await expect(page.getByText(/inline-fixture/)).toBeVisible()
  await expect(page.locator(".messages img")).toHaveCount(0)
  expect(remote).toEqual([])
})

test("empty, missing, no matches and failed transport have distinct recoverable states", async ({
  page,
}) => {
  await page.goto(selection("studio", "ses_empty"))
  await expect(page.getByText("No settled messages in this session yet.")).toBeVisible()
  await page.getByRole("textbox", { name: "Find a session" }).fill("there-is-no-such-session")
  await expect(page.getByText("No matching sessions.")).toBeVisible()
  await page.getByRole("button", { name: "Clear filters" }).click()
  await expect(page.getByRole("link", { name: "An empty session" })).toBeVisible()
  await page.goto(selection("studio", "missing"))
  await expect(page.getByRole("alert")).toContainText("This session is no longer in the archive.")
  let fail = true
  await page.route("**/api/sessions?*", async (route) =>
    fail ? route.abort("failed") : route.continue(),
  )
  await page.goto("/?section=sessions")
  await expect(page.getByRole("alert")).toContainText("Couldn’t load the archive.")
  fail = false
  await page.getByRole("button", { name: "Try again" }).click()
  await expect(page.getByRole("navigation", { name: "Sessions" }).getByRole("link")).toHaveCount(6)
})

test("an expired Access login reloads the page instead of showing an error", async ({ page }) => {
  let expired = true
  await page.route("**/api/sessions?*", async (route) => {
    if (!expired) return route.continue()
    expired = false
    return route.fulfill({ status: 302, headers: { location: "https://login.invalid/" } })
  })
  let loads = 0
  page.on("load", () => loads++)
  await page.goto("/?section=sessions")
  await expect(page.getByRole("navigation", { name: "Sessions" }).getByRole("link")).toHaveCount(6)
  expect(loads).toBe(2)
  await expect(page.getByRole("alert")).toHaveCount(0)
})

test("errors, shell output and unfamiliar message types remain inspectable", async ({ page }) => {
  await page.goto(selection("laptop", "ses_errors"))
  const turn = page.locator(".assistant-turn")
  await expect(turn.locator(".prose, details > summary")).toHaveText([
    /First span: investigating Café 東京. 🧭/,
    /read.*Failed/,
    /Second span: the file was missing/,
    /Assistant error/,
  ])
  await turn.locator("summary").filter({ hasText: "read" }).click()
  await expect(
    page.getByText('"message": "The synthetic file does not exist."', { exact: false }),
  ).toBeVisible()
  await turn.locator("summary").filter({ hasText: "Assistant error" }).click()
  await expect(page.getByText('"message": "Synthetic assistant stopped."', { exact: false })).toBeVisible()
  await page.locator("summary").filter({ hasText: "Compaction failed" }).click()
  await expect(
    page.getByText('"message": "Compaction did not complete."', { exact: false }),
  ).toBeVisible()
  await page.locator("summary").filter({ hasText: "Shell" }).click()
  await expect(page.getByText("hello", { exact: true })).toBeVisible()
  await expect(page.getByText("Exit code: 7")).toBeVisible()
  await expect(page.getByText("Output was truncated.")).toBeVisible()
  await page.locator('[data-message-id="future"] summary').filter({ hasText: "Session event" }).click()
  await expect(
    page.getByText("Future message fields remain readable.", { exact: false }),
  ).toBeVisible()
})

test("a detail retry and session reload cannot display evidence from a newer revision", async ({
  page,
  request,
}) => {
  await page.goto(selection("laptop", "ses_errors"))
  const tool = page.locator("details.tool").filter({ hasText: "read" })
  await expect(tool).toHaveCount(1)
  await page.route("**/api/message-detail?*", (route) => route.abort(), { times: 1 })
  await tool.locator("summary").click()
  await expect(tool.getByRole("alert")).toContainText("Couldn’t load these details.")

  const fixture = fixtures.find((fixture) => fixture.id === "ses_errors")!
  const changed = JSON.stringify(fixture.messages).replace(
    "The synthetic file does not exist.",
    "The newer result is now archived.",
  )
  const replacement: typeof fixture = { ...fixture, messages: JSON.parse(changed) }
  const body = envelope(replacement, "1")
  const response = await request.post(
    `${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${fixture.id}/snapshot`,
    { headers: { authorization: `Bearer ${sources.laptop!.token}` }, data: body },
  )
  expect(response.status()).toBe(200)
  await tool.getByRole("button", { name: "Try again" }).click()
  await expect(tool.getByRole("alert")).toContainText("This session changed.")
  await expect(tool).not.toContainText("The newer result")
  await tool.getByRole("button", { name: "Reload session" }).click()
  await expect(tool).not.toHaveAttribute("open", "")
  await tool.locator("summary").click()
  await expect(tool).toContainText("The newer result is now archived.")
})

test("mobile navigation, keyboard search and long output do not overflow the viewport", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/?section=sessions")
  await expect(page.getByRole("complementary", { name: "Session archive" })).toBeHidden()
  const show = page.getByRole("button", { name: "Show sessions" })
  const hide = page.getByRole("button", { name: "Hide sessions" })
  await show.click()
  await expect(hide).toBeFocused()
  await hide.click()
  await expect(show).toBeFocused()
  await show.click()
  await expect(page.locator("main")).toHaveAttribute("inert", "")
  await page.getByRole("link", { name: "A quieter session browser" }).click()
  await expect(page.getByRole("complementary", { name: "Session archive" })).toBeHidden()
  await expect(
    page.getByRole("heading", { name: "A quieter session browser", exact: true }),
  ).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
  await page.screenshot({ path: path.join(artifacts, "spool-mobile.png") })
  await page.keyboard.press("/")
  await expect(page.getByRole("textbox", { name: "Find a session" })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("complementary", { name: "Session archive" })).toBeHidden()
  await page.setViewportSize({ width: 1440, height: 1050 })
  await expect(page.getByRole("complementary", { name: "Session archive" })).toBeVisible()
})

test("malformed opaque documents stay inspectable without breaking other sessions", async ({
  page,
  request,
}) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const messages = [
    { id: "malformed-assistant", type: "assistant" },
    { id: "malformed-user", type: "user", text: { preserved: "not-a-message-text" } },
    { id: "malformed-model", type: "model-switched" },
    {
      id: "malformed-parts",
      type: "assistant",
      agent: {},
      content: [
        null,
        { type: "text", text: {} },
        { type: "reasoning", text: 17 },
        { type: "tool", name: "broken", state: { input: null } },
      ],
    },
    { id: "malformed-compaction", type: "compaction", reason: {}, summary: 42 },
    { id: "malformed-system", type: "system", text: {} },
    { id: "malformed-shell", type: "shell", command: {} },
    {
      id: "future-shell-output",
      type: "shell",
      command: "synthetic",
      output: { preserved: "future shape" },
    },
  ]
  const body = {
    ...envelope(fixtures[0]!),
    info: { id: "ses_malformed", title: 42, location: { directory: {} }, time: { updated: 1e30 } },
    message_order: messages.map((message) => message.id),
    upsert_messages: messages,
    retrieval: { version: 1, title: "", repository: null, activity: 0, messages: messages.map(projectMessage) },
  }
  const response = await request.post(
    `${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/ses_malformed/snapshot`,
    {
      headers: { authorization: `Bearer ${sources.studio!.token}` },
      data: body,
    },
  )
  expect(response.status()).toBe(201)
  await page.goto("/?section=sessions")
  await expect(page.getByRole("navigation", { name: "Sessions" }).getByRole("link")).toHaveCount(7)
  await page.getByRole("link", { name: "Untitled session" }).click()
  await expect(page.getByRole("heading", { name: "Untitled session", exact: true })).toBeVisible()
  await page.locator('[data-message-id="malformed-user"] summary').click()
  await expect(page.getByText("not-a-message-text", { exact: false })).toBeVisible()
  const activity = page.locator("details.activity")
  await activity.locator(":scope > summary").click()
  await activity.locator("summary").filter({ hasText: "broken" }).click()
  await expect(page.getByText('"input": null', { exact: false })).toBeVisible()
  await page.locator('[data-message-id="future-shell-output"] summary').click()
  await expect(page.getByText('"preserved": "future shape"', { exact: false })).toBeVisible()
  await page.screenshot({ path: path.join(artifacts, "spool-raw-document.png") })
  await page.getByRole("link", { name: "A quieter session browser" }).click()
  await expect(page.getByRole("heading", { name: "Keep the conversation in focus" })).toBeVisible()
  expect(errors).toEqual([])
})

test("load only recent sessions, paginate on demand and search beyond the loaded page", async ({
  page,
  request,
}) => {
  for (let index = 0; index < 55; index++) {
    const label = String(index).padStart(2, "0")
    const fixture = {
      ...fixtures[0]!,
      id: `ses_recent_${label}`,
      title: `Recent ${label} conversation`,
      project: index % 2 ? "yard" : "spool",
      updated: Date.UTC(2027, 0, 1) + index,
      messages: [],
    }
    const response = await request.post(
      `${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${fixture.id}/snapshot`,
      { headers: { authorization: `Bearer ${sources.studio!.token}` }, data: envelope(fixture) },
    )
    expect(response.status()).toBe(201)
  }
  let inventoryRequests = 0
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/sessions") inventoryRequests++
  })
  await page.goto("/?section=sessions")
  await page.waitForLoadState("networkidle")
  const rows = page.locator(".session-row")
  await expect(rows).toHaveCount(50)
  expect(inventoryRequests).toBe(1)
  expect(await rows.locator(".session-title").allTextContents()).toEqual(
    Array.from(
      { length: 50 },
      (_, index) => `Recent ${String(54 - index).padStart(2, "0")} conversation`,
    ),
  )
  await expect(page.getByRole("button", { name: "Filter by source" })).toBeVisible()
  await page.screenshot({ path: path.join(artifacts, "spool-recent-sidebar.png") })
  await page.keyboard.press("o")
  const order = page.getByRole("combobox", { name: "Order by" })
  await expect(order).toBeFocused()
  await order.press("ArrowDown")
  await order.press("Enter")
  await expect(rows.nth(1)).toHaveText("Recent 52 conversation")
  await page.reload()
  await expect(rows.nth(1)).toHaveText("Recent 52 conversation")
  await page.getByRole("button", { name: "Order by" }).click()
  await expect(page.getByRole("option", { selected: true })).toHaveText("By project")
  await page.getByRole("option", { name: "Most recent" }).click()
  await expect(rows.nth(1)).toHaveText("Recent 53 conversation")
  await page.getByRole("button", { name: "Load more sessions" }).click()
  await expect(rows).toHaveCount(62)
  await expect(page.getByRole("button", { name: "Load more sessions" })).toHaveCount(0)
  await page.reload()
  await expect(rows).toHaveCount(50)
  const list = page.getByRole("navigation", { name: "Sessions", exact: true })
  const scrollTop = () => list.evaluate(node => node.scrollTop)
  await list.evaluate(node => { node.scrollTop = node.scrollHeight })
  expect(await scrollTop()).toBeGreaterThan(0)
  await page.getByRole("textbox", { name: "Find a session" }).fill("conversation")
  await expect.poll(() => inventoryRequests).toBeGreaterThan(3)
  await expect.poll(scrollTop).toBe(0)
  await page.keyboard.press("/")
  await expect(page.getByRole("textbox", { name: "Find a session" })).toBeFocused()
  await page.getByRole("textbox", { name: "Find a session" }).fill("Recent 00")
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toHaveText("Recent 00 conversation")
  await rows.first().click()
  await expect(
    page.getByRole("heading", { name: "Recent 00 conversation", exact: true }),
  ).toBeVisible()
})

for (const format of ["raw", "before-outline", "current"]) {
  test(`Markdown boundaries and file evidence survive storage changes (${format})`, async ({ page, request }) => {
    const id = `ses_evidence_${format}`
    const file = (name: string) => ({ type: "file", mime: "image/png", name, data: `evidence-${name}` })
    const messages = [
      { id: "question", type: "user", text: "Compare these.", files: [file("first.png"), file("second.png"),
        { ...file("preview.png"), data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" }] },
      {
        id: "answer", type: "assistant", agent: "build", content: [
          { type: "text", text: "```text\n未完" },
          { type: "tool", name: "read", state: {
            input: { path: `folder/${"long-name-".repeat(32)}` },
            status: "completed", content: [file("nested.png")],
          } },
          { type: "text", text: "## Result 🚀" },
          { type: "file", name: "answer.png", data: "evidence-answer.png" },
        ],
      },
      { id: "failed", type: "compaction", status: "failed", reason: "manual", error: "Summary failed." },
    ]
    const body = envelope({ ...fixtures[0]!, id })
    const projections = messages.map(projectMessage)
    if (format === "before-outline") for (const message of projections) delete message.outline
    const result = await request.post(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${id}/snapshot`, {
      headers: { authorization: `Bearer ${sources.studio!.token}` },
      data: {
        ...body, upsert_messages: messages, message_order: messages.map(message => message.id),
        retrieval: format === "raw" ? undefined : { ...body.retrieval, messages: projections },
      },
    })
    expect(result.status()).toBe(201)
    await expect.poll(async () => {
      const response = await request.get(`/api/sessions/${id}?view=timeline`)
      const data: Transcript = await response.json()
      return data.messages.filter(message => "timeline" in message).length
    }).toBe(messages.length)
    const requests: string[] = []
    page.on("request", request => {
      const url = new URL(request.url())
      if (url.pathname === "/api/message-detail") requests.push(url.searchParams.get("index")!)
    })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/sessions/${id}#2`)
    await expect(page.getByRole("heading", { name: "Result 🚀" })).toBeVisible()
    await expect(page.locator('[id="2"] pre')).toHaveText("未完")
    await expect(page.getByRole("button", { name: "Inspect second.png" })).toBeVisible()
    expect(requests).toEqual(["1"])
    const open = async (label: string) => page.locator("summary").filter({ hasText: label }).click()
    await page.getByRole("button", { name: "Inspect second.png" }).click()
    await expect(page.getByText(/evidence-second\.png/)).toBeVisible()
    await expect(page.getByText(/evidence-first\.png/)).toHaveCount(0)
    await page.keyboard.press("Escape")
    const preview = page.getByRole("button", { name: "Enlarge preview.png" })
    await expect(preview.getByRole("img")).toHaveJSProperty("naturalWidth", 1)
    await preview.click()
    await expect(page.getByRole("dialog", { name: "preview.png" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(preview).toBeFocused()
    await page.getByRole("button", { name: "Inspect answer.png" }).click()
    await expect(page.getByText(/evidence-answer\.png/)).toBeVisible()
    await page.keyboard.press("Escape")
    await open("read")
    const name = page.locator(".tool-name")
    await expect(name).toHaveText("read")
    expect(await name.evaluate(el =>
      el.scrollWidth === el.clientWidth && el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight),
    )).toBe(true)
    await page.getByRole("button", { name: "Inspect nested.png" }).click()
    await expect(page.getByText(/evidence-nested\.png/)).toBeVisible()
    await page.keyboard.press("Escape")
    await open("Compaction")
    await expect(page.getByText("Summary failed.", { exact: true })).toBeVisible()
    await expect(page.getByText(/^Compaction failed(?: · manual)?$/, { exact: true })).toBeVisible()
    expect(await page.locator(".conversation-scroll").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    expect(requests.sort()).toEqual(["1", "2", "3"])
    await page.screenshot({ path: path.join(artifacts, `spool-mobile-evidence-${format}.png`) })
  })
}

test("a linked tool stays visible when an earlier page joins its activity", async ({ page, request }) => {
  const id = "ses_paged_activity"
  const tools = ["Earlier tool", "Linked tool"].map((name, index) => ({
    id: `tool-${index}`, type: "assistant", agent: "build",
    content: [{ type: "tool", name, state: { input: "fixture", content: [{ type: "text", text: `${name} result` }] } }],
  }))
  const messages = [
    ...tools,
    ...Array.from({ length: 99 }, (_, index) => ({ id: `prompt-${index}`, type: "user", text: `Prompt ${index}` })),
  ]
  const body = envelope({ ...fixtures[0]!, id })
  const response = await request.post(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${id}/snapshot`, {
    headers: { authorization: `Bearer ${sources.studio!.token}` },
    data: {
      ...body, upsert_messages: messages, message_order: messages.map(message => message.id),
      retrieval: { ...body.retrieval, messages: messages.map(projectMessage) },
    },
  })
  expect(response.status()).toBe(201)
  await page.goto(`/sessions/${id}#2`)
  const linked = page.locator('[id="2"]')
  const activity = page.locator("details.activity")
  await expect(linked).toBeInViewport()
  await expect(activity).toHaveCount(0)
  await page.getByRole("button", { name: "Show earlier messages" }).click()
  await expect(activity).toHaveAttribute("open", "")
  await expect(linked).toBeInViewport()
  await expect(linked).toContainClass("linked")
  await linked.locator("summary").click()
  await expect(linked.getByText("Linked tool result")).toBeVisible()
})

test("original messages stay exact and a mismatched outline cannot label another tool's result", async ({ page, request }) => {
  const session = selection("studio", "ses_reader")
  await page.route(`**${session.replace("/sessions/", "/api/sessions/")}?view=timeline`, async route => {
    const url = new URL(route.request().url())
    url.searchParams.set("view", "conversation")
    const response = await route.fetch({ url: url.href })
    const transcript: Transcript = await response.json()
    const message = transcript.messages.find(message => message.index === 4)
    if (!message || "raw" in message || "timeline" in message || !message.outline?.parts) throw new Error("Expected the projected fixture")
    const [thinking, read, bash, ...reply] = message.outline.parts
    message.outline.parts = [thinking, bash, read, ...reply]
    await route.fulfill({ response, json: transcript })
  })
  await page.goto(`${session}#4`)
  const details = `/api/message-detail?source=${sources.studio!.source_id}&session=ses_reader&revision=1&index=4`
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.getByRole("button", { name: "Copy text of message 4" }).click()
  const copied = await page.evaluate(() => navigator.clipboard.readText())
  expect(copied).toContain("### Keep the conversation in focus")
  expect(copied).toContain("\n\nOne more thing: Café 東京. 🚀")
  expect(copied).not.toMatch(/Keep the reading experience simple|cargo test --workspace/)
  const original = page.getByRole("link", { name: "Open original message 4", exact: true })
  await expect(original).toHaveAttribute("href", details)
  const response = await request.get((await original.getAttribute("href"))!)
  expect(response.status()).toBe(200)
  expect(await response.text()).toBe(JSON.stringify(primaryMessages[3]))
  await page.locator("details.activity > summary").click()
  const tool = page.locator("details.tool").filter({ hasText: "bash" })
  await tool.locator("summary").click()
  await expect(tool).toContainText("These details don’t match the conversation.")
  await expect(tool).not.toContainText("Router::new()")
  await expect(tool.getByRole("link", { name: "Open original message" })).toHaveAttribute("href", details)
})

test("a late speech match and a tool past the display limit land on their excerpts", async ({ page, request }) => {
  const session = "ses_long_passage"
  const marker = "Exact long passage zephyr"
  const toolResult = "Cited output past the display limit"
  const original = { id: "late", type: "assistant", content: [
    { type: "text", text: "Opening context.\n\n".repeat(3200) + marker },
    ...new Array(300).fill(null),
    { type: "tool", name: "read", state: { status: "completed", content: [{ type: "text", text: toolResult }] } },
  ] }
  expect((await request.post(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${session}/snapshot`, {
    headers: { authorization: `Bearer ${sources.studio!.token}` },
    data: { base_revision: null, format: "opencode.v2", upstream_version: "synthetic", collector_version: "synthetic",
      captured_at: "2023-01-01T10:30:30Z", info: { id: session, title: "Long passage fixture" },
      upsert_messages: [original], message_order: [original.id] },
  })).status()).toBe(201)
  await expect.poll(async () => {
    const result = await request.get(`/api/sessions?${new URLSearchParams({ q: marker })}`)
    return (await result.json()).sessions[0]?.session_id
  }).toBe(session)
  await page.goto("/?section=sessions")
  await page.getByRole("textbox", { name: "Find a session" }).fill(marker)
  const hit = page.getByRole("link", { name: "Long passage fixture" })
  await expect(hit).toBeVisible()
  await page.goto((await hit.getAttribute("href"))!)
  const excerpt = page.getByLabel("Cited passage")
  await expect(excerpt).toContainText(marker)
  await expect(excerpt).toBeInViewport({ ratio: 1 })

  const originalLink = page.getByRole("link", { name: "More activity in original message" })
  await expect(originalLink).toBeVisible()
  const raw = await request.get((await originalLink.getAttribute("href"))!)
  expect(await raw.json()).toEqual(original)
  await page.getByRole("button", { name: "Search this transcript" }).click()
  await page.getByRole("searchbox", { name: "Search text and tool evidence" }).fill(toolResult)
  await page.getByRole("button", { name: "Find", exact: true }).click()
  await page.getByRole("link", { name: /#1 .*Cited output past the display limit/s }).click()
  await expect(excerpt).toContainText(toolResult)
  await expect(excerpt).toBeInViewport({ ratio: 1 })

  await page.goto(`${selection("studio", session)}?entry=late&revision=1&kind=speech&part=0&offset=16000`)
  await expect(page.getByRole("alert")).toContainText("This passage changed")
})

test("the browser verifies and downloads a capture near both upload limits", async ({ page, request }) => {
  test.setTimeout(60_000)
  const session = "ses_large_export"
  const large = largeTranscript(session)
  expect((await request.post(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${session}/snapshot`, {
    headers: { authorization: `Bearer ${sources.studio!.token}`, "content-type": "application/json" },
    data: large.body,
  })).status()).toBe(201)
  await page.goto(selection("studio", session))
  const downloading = page.waitForEvent("download")
  await page.getByRole("button", { name: "Download transcript" }).click()
  const download = await downloading
  const bytes = await readFile((await download.path())!)
  expect(bytes.length).toBeGreaterThan(64 * 1024 * 1024)
  const [manifest, entry] = decodeExport(bytes.toString())
  expect(manifest.info).toBe(large.info)
  expect(entry.original === large.original).toBe(true)
  expect(entry.rendering === large.rendering).toBe(true)
  expect(entry.conversation_spans).toEqual(large.conversation_spans)
})
