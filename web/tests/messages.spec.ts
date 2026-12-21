import { expect, test } from "@playwright/test"
import path from "node:path"
import { conversation, conversationLog } from "../../dev/antigravity"
import { transcript } from "../../plugin/src/antigravity"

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

test("Antigravity shows the conversation and paired results without a composer", async ({ page }) => {
  const { info, messages } = transcript(conversation, conversationLog, "/synthetic/projects/flight")
  const response = await fetch(`${process.env.SPOOL_INGEST_URL}/v1/sync/sessions/${conversation}/snapshot`, {
    method: "POST",
    headers: { authorization: `Bearer ${sources.studio!.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      base_revision: null, format: "antigravity.v1", upstream_version: "unknown",
      collector_version: "synthetic", captured_at: new Date().toISOString(),
      info, message_order: messages.map(m => m.id), upsert_messages: messages,
    }),
  })
  expect(response.status).toBe(201)
  await page.goto(`/sessions/${conversation}#2`)
  await expect(page.getByText("Ready for liftoff. 🚀")).toBeVisible()
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0)
  await expect(page.locator(".agent-label")).toHaveText("Antigravity")
  const tool = page.locator("details.tool").filter({ hasText: "read_file" })
  await tool.locator("summary").click()
  await expect(tool).toContainText("const launchWindow = 42")
  await expect(tool).not.toContainText("Orbital tests passed")
  await page.screenshot({ path: path.join(artifacts, "spool-antigravity.png") })
})
