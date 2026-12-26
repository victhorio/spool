import { expect, test } from "@playwright/test"
import path from "node:path"
import { conversation, conversationLog, logSteps } from "../../dev/antigravity"
import { transcript } from "../../plugin/src/antigravity"
import { projectRetrieval } from "../../plugin/src/projection"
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

/** The studio machine's plugin polling: its heartbeat, which also collects its messages. */
async function poll(running: string[]): Promise<Delivery[]> {
  const response = await fetch(`${server}/v1/poll`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${sources.studio!.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ running, delivered: [] }),
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { messages: Delivery[] }).messages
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
  const updated = await fetch(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/ses_security/snapshot`, {
    method: "POST",
    headers: { authorization: `Bearer ${sources.studio!.token}`, "content-type": "application/json" },
    body: JSON.stringify(envelope(fixture, "1")),
  })
  expect(updated.status).toBe(200)
  await page.locator("summary").filter({ hasText: "tracker.png" }).click()
  await page.getByRole("button", { name: "Reload session" }).click()
  await expect(page.locator("summary").filter({ hasText: "tracker.png" })).toBeVisible()
  await expect(message).toHaveValue("Please rerun the checks.\nThen report back.")
  await page.screenshot({ path: path.join(artifacts, "spool-composer.png") })
  await message.press("ControlOrMeta+Enter")
  await expect(page.getByRole("status").filter({ hasText: "Sent." })).toBeVisible()
  await expect(message).toHaveValue("")
  expect(await collected).toEqual([
    {
      id: expect.any(String),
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
    const log = conversationLog + logSteps({
      step_index: 5, type: "ERROR_MESSAGE", status: "ERROR", content: "Flight interrupted.",
    })
    const { info, messages } = transcript(id, log, "/synthetic/projects/flight")
    const retrieval = projectRetrieval({ info, messages }, messages, null)
    if (format === "before-outline") for (const message of retrieval.messages) delete message.outline
    const response = await request.post(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${id}/snapshot`, {
      headers: { authorization: `Bearer ${sources.studio!.token}` },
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
    await expect(page.locator(".agent-label")).toHaveText("Antigravity")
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
