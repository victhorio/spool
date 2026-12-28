import { expect, test } from "bun:test"
import { rm } from "node:fs/promises"
import { dirname } from "node:path"
import { saveTranscript } from "./transcript"

test("a compact reference downloads an unchanged, native transcript manifest", async () => {
  const compact = "0/3950"
  const native = "00000000-0000-0000-0000-000000000001/ses_target"
  const url = "https://spool.example"
  let session = native
  let requested = compact
  const call = () => saveTranscript({
    url, async fetch(route) {
      expect(route).toBe(`/v1/transcript-export?${new URLSearchParams({ session: requested, revision: "1" })}`)
      const manifest = JSON.stringify({ format: "spool.transcript.v2", session, revision: "1", count: 0, info: "{}" }) + "\n"
      const sha256 = new Bun.CryptoHasher("sha256").update(manifest).digest("hex")
      return new Response(manifest + JSON.stringify({ end: 0, sha256 }) + "\n")
    },
  }, { session: `${url}/sessions/${requested}?revision=1` })
  const result = JSON.parse(await call())
  expect(result).toMatchObject({ session: native, revision: "1", verified: true })
  try {
    const manifest = (await Bun.file(result.path).text()).split("\n")[0]!
    expect(JSON.parse(manifest).session).toBe(native)
  } finally {
    await rm(dirname(result.path), { recursive: true })
  }
  session = compact
  expect(JSON.parse(await call())).toEqual({ error: { code: "export_failed" } })
  requested = native
  session = native.replace("ses_target", "ses_other")
  expect(JSON.parse(await call())).toEqual({ error: { code: "export_failed" } })
})
