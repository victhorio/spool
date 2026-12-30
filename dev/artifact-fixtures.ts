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
    { name: "rollout.svg", type: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="90" viewBox="0 0 240 90" role="img" aria-labelledby="title">
      <title id="title">Export traffic on the new queue: East 100%, West 100%, Europe 0%</title>
      <path d="M64 16h124m-124 29h124m-124 29h124" stroke="#c9cfd8" stroke-width="1.25"/>
      <g fill="none" stroke-linecap="round">
        <path stroke="#00B3DB" stroke-width="5" opacity=".7" d="M65 16q28-2 61 0t61-1M65 45q35 1 63 0t59 1"/>
        <path stroke="#252830" stroke-width="1.25" d="M64 16h123M64 45h123M64 12v8m124-8v8m-124 21v8m124-8v8m-124 21v8m124-8v8"/>
      </g>
      <circle cx="64" cy="74" r="3.4" fill="white" stroke="#F36AA7" stroke-width="2"/>
      <g fill="#252830" font-family="Katagami Sans, sans-serif" font-size="12" font-weight="600">
        <text x="0" y="20">East</text><text x="0" y="49">West</text><text x="0" y="78">Europe</text>
      </g>
      <g fill="#252830" text-anchor="end" font-family="OpenMono, monospace" font-size="11">
        <text x="238" y="20">100%</text><text x="238" y="49">100%</text><text x="238" y="78">0%</text>
      </g>
    </svg>` },
    { name: "checklist.txt", type: "text/plain", body: [
      "Europe rollout · Friday, 14:00 UTC",
      "[ ] Check the last 30 minutes in East and West: p95 queue wait under 250 ms and no failed exports.",
      "[ ] Confirm who can revert the route.",
      "[ ] Start Europe at 10%. Return it to 0% if either traffic check fails.",
    ].join("\n") + "\n" },
    { name: "routing-baseline.csv", type: "text/csv", body: "region,new_queue_percent\nEast,100\nWest,100\nEurope,0\n" },
  ])
  const overview = await fixtures.page(artifact, "Overview", "text/html", `<!doctype html>
    <html lang="en">
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Release walkthrough</title>
    <style>
      body { margin:0; background:white; color:#252830; font:17px/1.5 "Katagami Sans",system-ui,sans-serif; }
      main { box-sizing:border-box; max-width:45rem; margin:auto; padding:clamp(24px,5vw,52px) clamp(18px,5vw,40px); }
      h1,h2 { margin:0; font-weight:650; line-height:1.25; }
      h1 { font-size:clamp(27px,5vw,34px); letter-spacing:-.025em; }
      h2 { font-size:22px; }
      p { margin:9px 0 0; }
      code { font:.88em OpenMono,ui-monospace,monospace; }
      figure { max-width:26rem; margin:21px 0 27px; padding:7px 0 10px; border-bottom:1px solid #e4e7ec; }
      img { display:block; width:100%; max-width:24rem; height:auto; }
      figcaption { margin-top:6px; color:#555d68; font-size:14px; }
    </style>
    <main>
      <h1>Release walkthrough</h1>
      <p>The new export queue serves all traffic in East and West. Europe stays on the old queue until Friday’s checks pass.</p>
      <figure>
        <img src="./rollout.svg" alt="East and West send 100% of export traffic to the new queue. Europe sends 0%.">
        <figcaption>Share of export traffic on the new queue</figcaption>
      </figure>
      <h2>Before Europe</h2>
      <p>At <code>14:00 UTC</code> Friday, review 30 minutes of traffic in East and West. If p95 queue wait is below <code>250 ms</code> and no exports failed, start Europe at <code>10%</code>. Return it to <code>0%</code> if either check fails during the ramp.</p>
    </main>
    </html>`)
  const checklist = await fixtures.page(artifact, "Verification", "text/markdown",
    `# Verification

Use the same 30-minute window in East and West before changing the Europe route.

![Regional rollout](rollout.svg)

- Confirm p95 queue wait is below \`250 ms\` in both regions and no exports failed.
- Confirm who can revert the route before starting Europe at \`10%\`.
- Return Europe to \`0%\` if either traffic check fails during the ramp.

[Download the checklist](checklist.txt)`)
  return { artifact_id: artifact, pages: [overview, checklist] }
}

if (import.meta.main) {
  const [, , origin, tokenFile] = process.argv
  assert.ok(origin && tokenFile, "Usage: bun dev/artifact-fixtures.ts LOOPBACK_URL DISPOSABLE_SOURCE_TOKEN_FILE")
  const fixture = await seedArtifactWalkthrough(artifactFixtures(origin, (await Bun.file(tokenFile).text()).trim()))
  console.log(JSON.stringify(fixture, null, 2))
}
