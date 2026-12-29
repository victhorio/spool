import { expect, test } from "@playwright/test"
import path from "node:path"
import { conversation, flightTranscript } from "../../dev/antigravity"
import { projectRetrieval } from "../../transcript/projection"
import { envelope, fixtures } from "./fixtures"

const sources: Record<string, { source_id: string; token: string }> = JSON.parse(
  process.env.SPOOL_WEB_FIXTURES!,
)
const server = process.env.SPOOL_WEB_URL!
const artifacts = path.resolve(import.meta.dirname, "../../.local/web-artifacts")

interface Delivery {
  id: string
  session: string
  text: string
  from: { session: string; source: string } | null
}

/** Announce studio's presence and collect the owner's message. */
async function poll(running: string[]): Promise<Delivery[]> {
  const response = await fetch(`${server}/v1/delivery/poll`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${sources.studio!.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ running, starts_enabled: false, model_selection: true, outcomes: [] }),
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { commands: Delivery[] }).commands
}

test("the owner messages a running session, and only sessions on online machines", async ({
  page,
}) => {
  const collected = poll(["ses_security"])
  await expect(async () => {
    await page.goto("/sessions/ses_security")
    await expect(page.locator(".session-status")).toHaveText("Running", { timeout: 1_000 })
  }).toPass()
  // Other tests add newer sessions, so search for this one.
  await page.getByRole("textbox", { name: "Find a session" }).fill("Untrusted")
  await expect(
    page.getByRole("link", { name: "Untrusted content stays inert" }).getByRole("img", { name: "Running" }),
  ).toBeVisible()

  const message = page.getByRole("textbox", { name: "Message" })
  await message.fill("Please rerun the checks.\nThen report back.")
  const fixture = fixtures.find(f => f.id === "ses_security")!
  await expect(page.getByRole("button", { name: "Inspect tracker.png" })).toBeVisible()
  const updated = await fetch(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/ses_security/snapshot`, {
    method: "POST",
    headers: { authorization: `Bearer ${sources.studio!.token}`, "content-type": "application/json" },
    body: JSON.stringify(envelope(fixture, "1")),
  })
  expect(updated.status).toBe(200)
  await page.getByRole("button", { name: "Inspect notes.txt" }).click()
  await page.getByRole("button", { name: "Reload session" }).click()
  await expect(page.getByRole("button", { name: "Inspect tracker.png" })).toBeVisible()
  await expect(message).toHaveValue("Please rerun the checks.\nThen report back.")
  await page.screenshot({ path: path.join(artifacts, "spool-composer.png") })
  await message.press("ControlOrMeta+Enter")
  await expect(page.getByRole("status").filter({ hasText: "Queued." })).toBeVisible()
  await expect(message).toHaveValue("")
  expect(await collected).toMatchObject([
    {
      id: expect.any(String),
      kind: "message",
      session: "ses_security",
      text: "Please rerun the checks.\nThen report back.",
      from: null,
    },
  ])

  await page.goto("/sessions/ses_paged")
  await expect(page.getByRole("heading", { name: /^A long conversation/ })).toBeVisible()
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0)
})

for (const [index, format] of ["raw", "before-outline", "current"].entries()) {
  test(`Antigravity preserves labels, errors and paired results (${format})`, async ({ page, request }) => {
    const id = conversation.slice(0, -1) + index
    const { info, messages } = flightTranscript(id)
    const retrieval = projectRetrieval({ info, messages }, messages, null)
    if (format === "before-outline") for (const message of retrieval.messages) delete message.outline
    const response = await request.post(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${id}/snapshot`, {
      headers: { authorization: `Bearer ${sources.agy!.token}` },
      data: {
        base_revision: null, format: "antigravity.v1", upstream_version: "unknown",
        collector_version: "synthetic", captured_at: new Date().toISOString(),
        info, message_order: messages.map(m => m.id), upsert_messages: messages,
        retrieval: format === "raw" ? undefined : retrieval,
      },
    })
    expect(response.status()).toBe(201)
    await expect.poll(async () => {
      const response = await request.get(`/api/sessions/${id}?view=timeline`)
      const data = await response.json()
      return data.messages.filter((message: object) => "timeline" in message).length
    }).toBe(messages.length)
    await page.goto(`/sessions/${id}#2`)
    await expect(page.getByText("Ready for liftoff. 🚀")).toBeVisible()
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0)
    await expect(page.getByText("This conversation was opened outside Spool. You can search and read it here.")).toBeVisible()
    await expect(page.getByRole("group", { name: "Assistant · Antigravity" })).toBeVisible()
    const event = page.locator('[id="4"]')
    await expect(event.locator("summary")).toContainText("Error")
    await event.locator("summary").click()
    await expect(event).toContainText("Flight interrupted.")
    await expect(event).toContainText("Error")
    const tool = page.locator("details.tool").filter({ hasText: "read_file" })
    await expect(tool.locator("summary")).toContainText("read_file")
    await tool.locator("summary").click()
    await expect(tool).toContainText("launch.ts")
    await expect(tool).toContainText("const launchWindow = 42")
    await expect(tool).not.toContainText("Orbital tests passed")
    const command = page.locator("details.tool").filter({ hasText: "run_command" })
    await expect(command.locator(".tool-name")).toHaveText("run_command")
    expect(await command.locator(".tool-name").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.screenshot({ path: path.join(artifacts, `spool-antigravity-${format}.png`) })
    await command.locator("summary").click()
    await expect(command).toContainText("bun test")
    await expect(command).toContainText("Orbital tests passed")
    await expect(command).toContainText("Exit code: 0")
  })
}

test("only live managed Antigravity sessions can receive messages", async ({ page, request }) => {
  test.setTimeout(45_000)
  const id = "00000000-1111-4222-8333-444444444445"
  const instance = crypto.randomUUID()
  const oc = sources.laptop!
  const agy = sources.agy!
  const ingest = process.env.SPOOL_INGEST_URL!
  const post = (route: string, source: typeof agy, data: object) => request.post(`${ingest}${route}`, {
    headers: { authorization: `Bearer ${source.token}` }, data,
  })
  async function pollAgy(managed: string[], outcomes: { id: string; result: { state: string } }[] = []) {
    const response = await post("/v1/delivery/poll", agy, {
      runtime: "antigravity", instance, managed, running: [], starts_enabled: true,
      model_selection: false, outcomes, wait_ms: 100,
    })
    expect(response.status()).toBe(200)
    return (await response.json()).commands as Delivery[]
  }
  const ocPresence = post("/v1/delivery/poll", oc, {
    running: [], starts_enabled: false, model_selection: true, outcomes: [], wait_ms: 0,
  })
  await expect.poll(async () => {
    const response = await post("/v1/delivery/machines", agy, { machine: oc.source_id })
    return (await response.json()).machines?.[0]?.online
  }).toBe(true)
  await pollAgy([])
  const requestID = Bun.randomUUIDv7()
  const started = post("/v1/delivery/start", oc, {
    id: requestID, from: "ses_paged", machine: agy.source_id, text: "Illustrate managed reachability.",
  })
  let offers: Delivery[] = []
  await expect.poll(async () => {
    offers = await pollAgy([])
    return offers.some(command => command.id === requestID)
  }).toBe(true)
  const registered = await post("/v1/delivery/register", agy, { id: requestID, session: id, instance })
  expect(registered.status()).toBe(200)
  const { session_ref: reference } = await registered.json()
  expect(reference).toMatch(/^0\/[1-9]\d*$/)
  const { info, messages } = flightTranscript(id)
  const earlier = Array.from({ length: 100 }, (_, index) => ({
    id: `earlier-${index}`, type: "user", text: `Earlier synthetic message ${index}`,
    time: { created: info.time.created - 100 + index },
  }))
  const ordered = [...earlier, ...messages]
  expect((await post(`/v1/sync/sessions/${id}/snapshot`, agy, {
    base_revision: null, format: "antigravity.v1", upstream_version: "unknown",
    collector_version: "synthetic", captured_at: new Date().toISOString(), info,
    message_order: ordered.map(message => message.id), upsert_messages: ordered,
  })).status()).toBe(201)
  await pollAgy([id], [{ id: requestID, result: { state: "accepted" } }])
  await page.goto(`/sessions/${reference}`)
  await expect(page.locator(".session-status")).toHaveText("Online")
  const composer = page.getByRole("textbox", { name: "Message" })
  await composer.fill("Show the managed conversation.")
  await page.screenshot({ path: path.join(artifacts, "spool-antigravity-managed.png") })
  await composer.press("ControlOrMeta+Enter")
  await expect(page.getByRole("status").filter({ hasText: "Queued." })).toBeVisible()
  expect(await pollAgy([id])).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "message", session: id, text: "Show the managed conversation.", from: null }),
  ]))

  const paged = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.route(url => url.pathname === `/api/sessions/${reference}` && url.searchParams.has("cursor"), async route => {
    const response = await route.fetch()
    paged.resolve()
    await release.promise
    await route.fulfill({ response })
  })
  try {
    await page.getByRole("button", { name: "Show earlier messages" }).click()
    await paged.promise
    await pollAgy([])
    await composer.fill("The session disconnected while this view was open.")
    await composer.press("ControlOrMeta+Enter")
    await expect(page.getByRole("alert")).toHaveText("Message not sent. This session is no longer reachable.")
    await expect(composer).toHaveCount(0)
  } finally {
    release.resolve()
  }
  await expect(page.getByText("Earlier synthetic message 0", { exact: true })).toBeVisible()
  await expect(composer).toHaveCount(0)
  await page.reload()
  await expect(page.getByText("Ready for liftoff. 🚀")).toBeVisible()
  await expect(composer).toHaveCount(0)
  await expect(page.getByText("This conversation was opened outside Spool.", { exact: false })).toHaveCount(0)
  await page.screenshot({ path: path.join(artifacts, "spool-antigravity-offline.png") })
  expect((await started).status()).toBe(200)
  expect((await ocPresence).status()).toBe(200)
})
