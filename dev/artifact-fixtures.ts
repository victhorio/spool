import assert from "node:assert/strict"

type Contents = string | Uint8Array<ArrayBuffer>
type File = { name: string; type: string; body: Contents }
type Page = { page_id: string; title: string; revision: string; url: string }

export const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64",
)

export function artifactFixtures(origin: string, token: string) {
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname), "Use a disposable loopback archive")

  async function write<T>(route: string, status: number, type: string, body: Contents, method = "POST"): Promise<T> {
    const response = await fetch(new URL(route, origin), {
      method, headers: { authorization: `Bearer ${token}`, "content-type": type }, body,
    })
    assert.equal(response.status, status, `${method} ${route}: ${response.ok ? response.status : await response.text()}`)
    return response.json() as Promise<T>
  }

  return {
    async create(title: string, session?: string) {
      const query = session ? `?${new URLSearchParams({ session })}` : ""
      return (await write<{ artifact_id: string }>(`/v1/artifacts${query}`, 201, "application/json", JSON.stringify({ title }))).artifact_id
    },
    page(artifact: string, title: string, type: string, body: Contents) {
      return write<Page>(`/v1/artifacts/${artifact}/pages?${new URLSearchParams({ title })}`, 201, type, body)
    },
    async upload(artifact: string, files: File[]) {
      const buffers = files.map(file => Buffer.from(file.body))
      const manifest = files.map(({ name, type }, index) => ({ name, type, size: buffers[index]!.length }))
      const body = Buffer.concat([Buffer.from(`${JSON.stringify(manifest)}\n`), ...buffers])
      return (await write<{ attachments: { attachment_id: string; name: string }[] }>(
        `/v1/artifacts/${artifact}/attachments`, 201, "application/vnd.spool.attachment-batch", body,
      )).attachments
    },
    replace(page: Page, type: string, body: Contents) {
      return write<Page>(`/v1/pages/${page.page_id}?${new URLSearchParams({ expected_revision: page.revision })}`,
        200, type, body, "PUT")
    },
    remove(page: Page) {
      return write<{ page_id: string }>(`/v1/pages/${page.page_id}`, 200, "application/json",
        JSON.stringify({ expected_revision: page.revision, delete: true }), "PATCH")
    },
  }
}

export async function seedArtifactWalkthrough(fixtures: ReturnType<typeof artifactFixtures>) {
  const artifact = await fixtures.create("Release walkthrough")
  await fixtures.upload(artifact, [
    { name: "rollout.svg", type: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80" width="240" height="80">
      <rect x="12" y="24" width="216" height="32" rx="6" fill="#dae8ed" />
      <rect x="12" y="24" width="144" height="32" rx="6" fill="#007e93" />
      <text x="24" y="45" fill="white" font-family="sans-serif" font-size="14">2 of 3 regions</text>
    </svg>` },
    { name: "checklist.txt", type: "text/plain", body: "Synthetic checklist\n• Compare response times\n• Verify rollback owner\n" },
    { name: "unused.txt", type: "text/plain", body: "Synthetic file that no page references." },
  ])
  const overview = await fixtures.page(artifact, "Overview", "text/html", `<!doctype html>
    <meta charset="utf-8"><title>Overview</title>
    <main><h1>Release walkthrough</h1>
    <p>Two regions are live. The third is scheduled for Friday.</p>
    <img src="./rollout.svg" alt="Two of three regions live"></main>`)
  const checklist = await fixtures.page(artifact, "Verification", "text/markdown",
    "# Verification\n\n![Regional rollout](rollout.svg)\n\n[Download the checklist](checklist.txt)")
  return { artifact_id: artifact, pages: [overview, checklist] }
}

if (import.meta.main) {
  const [, , origin, tokenFile] = process.argv
  assert.ok(origin && tokenFile, "Usage: bun dev/artifact-fixtures.ts LOOPBACK_URL DISPOSABLE_SOURCE_TOKEN_FILE")
  const fixture = await seedArtifactWalkthrough(artifactFixtures(origin, (await Bun.file(tokenFile).text()).trim()))
  console.log(JSON.stringify(fixture, null, 2))
}
