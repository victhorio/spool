import { useEffect, useRef, useState } from "react"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { verifyTranscript } from "../../plugin/src/transcript-stream"
import { ArchiveError, request, sessionKey, type Transcript } from "./api"
import { Icon } from "./icons"

export function TranscriptDownload({ transcript }: { transcript: Transcript }) {
  const active = useRef<AbortController | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => () => {
    active.current?.abort()
    active.current = undefined
  }, [])

  async function download() {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setError("")
    try {
      const expected = { session: sessionKey(transcript), revision: transcript.revision }
      const response = await request(`/api/transcript-export?${new URLSearchParams(expected)}`, { signal: controller.signal })
      if (!response.body) throw Error("No transcript stream")
      const hash = sha256.create()
      const [file] = await Promise.all([
        response.clone().blob(),
        verifyTranscript(response.body, {
          update: line => { hash.update(line) },
          hex: () => bytesToHex(hash.digest()),
        }, expected),
      ])
      controller.signal.throwIfAborted()
      const url = URL.createObjectURL(file)
      const link = document.createElement("a")
      link.href = url
      link.download = "spool-transcript.ndjson"
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 0)
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(error instanceof ArchiveError && error.code === "session_changed"
          ? "This session changed. Open its latest revision to download it."
          : "Couldn’t verify the transcript. Please try again.")
        controller.abort()
      }
    } finally {
      if (active.current === controller) {
        active.current = undefined
        setBusy(false)
      }
    }
  }

  return <>
    <button className="icon-button" type="button" aria-label="Download transcript" data-tip="Download transcript"
      disabled={busy} onClick={download}>
      <Icon name="download" size={18} />
    </button>
    {busy && <span className="download-status" role="status">Verifying transcript…</span>}
    {error && <span className="download-status" role="alert">{error}</span>}
  </>
}
