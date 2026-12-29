import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"

export const artifactNames = [
  "spool_create_artifact", "spool_find_artifacts", "spool_read_artifact", "spool_update_artifact",
  "spool_add_page", "spool_read_page", "spool_update_page", "spool_upload_attachments", "spool_download_attachments",
]
export const artifactContent = "# Synthetic findings\n\nThe quartz cache misses on cold start.\n"
export const artifactImage = "fixture-evidence.png"
export const imageReference = `\n![Synthetic evidence](${artifactImage})\n`

export function artifactAgent<Call, Finish>(
  step: number, result: (name: string) => string, call: (name: string, input: unknown) => Call,
  finish: (text: string) => Finish, file: string,
): Call | Finish {
  if (step === 0) return call("skill", { id: "spool.publishing-artifacts" })
  if (step === 1) {
    assert.match(result("skill"), /spool_add_page/)
    return call("spool_create_artifact", { title: "Synthetic report" })
  }
  const { artifact_id } = JSON.parse(result("spool_create_artifact"))
  assert.match(artifact_id, /^art_/)
  if (step === 2) return call("spool_upload_attachments", { artifact_id, paths: [file] })
  const uploaded = JSON.parse(result("spool_upload_attachments")).attachments[0]
  assert.equal(uploaded.name, artifactImage)
  if (step === 3) return call("spool_add_page", {
    artifact_id, title: "Evidence", type: "markdown", content: artifactContent + imageReference,
  })
  const page = JSON.parse(result("spool_add_page"))
  const { page_id } = page
  if (step === 4) return call("spool_read_page", { page_id })
  const read = JSON.parse(result("spool_read_page"))
  if (step === 5) {
    assert.equal(read.revision, page.revision)
    assert.equal(read.content, undefined)
    assert.deepEqual(readFileSync(path.join(path.dirname(read.path), artifactImage)), readFileSync(file))
    return call("read", { path: read.path })
  }
  if (step === 6) {
    assert.match(result("read"), /The quartz cache misses on cold start\./)
    return call("spool_update_page", {
      page_id, expected_revision: read.revision, title: "Revised evidence", edits: [{ old: "cold start", new: "a cold start" }],
    })
  }
  const updated = JSON.parse(result("spool_update_page"))
  assert.equal(updated.url, page.url)
  assert.equal(updated.revision, "2")
  if (step === 7) return call("spool_download_attachments", { attachment_ids: [uploaded.attachment_id] })
  const downloaded = JSON.parse(result("spool_download_attachments")).attachments[0]
  if (step === 8) {
    assert.equal(downloaded.attachment_id, uploaded.attachment_id)
    assert.equal(path.basename(downloaded.path), uploaded.name)
    assert.deepEqual(readFileSync(downloaded.path), readFileSync(file))
    return call("spool_find_artifacts", { query: "QUARTZ cache" })
  }
  const found = JSON.parse(result("spool_find_artifacts"))
  assert.deepEqual(found.artifacts[0].matching_pages, [{ page_id, title: "Revised evidence" }])
  if (step === 9) return call("spool_read_artifact", { artifact_id })
  const index = JSON.parse(result("spool_read_artifact"))
  assert.equal(index.pages[0].page_id, page_id)
  assert.deepEqual(index.attachments, [uploaded])
  if (step === 10) return call("spool_update_artifact", { artifact_id, title: "Synthetic report, revised" })
  const renamed = JSON.parse(result("spool_update_artifact"))
  assert.equal(renamed.artifact_id, artifact_id)
  assert.equal(renamed.url, index.url)
  return finish(JSON.stringify({ artifact_id, page_id, attachment_id: uploaded.attachment_id, url: page.url, revision: updated.revision }))
}
