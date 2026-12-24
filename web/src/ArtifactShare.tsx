import { useId, useRef, useState } from "react"
import { ArchiveError, request, type Artifact } from "./api"
import "./artifact-share.css"

const paths = {
  share: "M12 15V3m-4 4 4-4 4 4m-9 3H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2",
  lock: "M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm6 5v2",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20Z",
  copy: "M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V9Zm6 0V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h4",
  check: "m5 12 4 4L19 6",
  close: "m6 6 12 12M18 6 6 18",
  open: "M13 5h6v6m0-6-9 9m8-1v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
}

function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  )
}

type Action = { method: "GET" | "PUT" } | { method: "DELETE"; token: string }
type Link = { token: string; url: string }

const errors: Record<Action["method"], string> = {
  GET: "Couldn’t check this artifact’s link. Try again.",
  PUT: "Couldn’t create a link. Try again.",
  DELETE: "Couldn’t revoke the link. Try again.",
}

export function ArtifactShare({ artifact, onChange }: { artifact: Artifact; onChange: (shared: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleID = useId()
  const [link, setLink] = useState<Link | null>()
  const [pending, setPending] = useState(false)
  const [confirmRevoke, setConfirmRevoke] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState("")

  async function update(action: Action) {
    setPending(true)
    setCopied(false)
    setError("")
    try {
      const { method } = action
      const response = await request(`/api/artifacts/${artifact.id}/share`, method === "DELETE" ? {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: action.token }),
      } : { method })
      const { share }: { share: Link | null } = await response.json()
      setLink(share)
      setConfirmRevoke(false)
      if (method !== "GET") onChange(share !== null)
    } catch (error) {
      if (error instanceof ArchiveError && error.code === "share_changed") {
        setLink(undefined)
        setConfirmRevoke(false)
        setError("The link changed. Check again.")
      } else {
        setError(errors[action.method])
      }
    } finally {
      setPending(false)
    }
  }

  function show() {
    dialog.current?.showModal()
    if (!pending) {
      setConfirmRevoke(false)
      setLink(undefined)
      void update({ method: "GET" })
    }
  }

  async function copy() {
    if (!link) return
    setError("")
    try {
      await navigator.clipboard.writeText(link.url)
      setCopied(true)
    } catch {
      setCopied(false)
      setError("Couldn’t copy link.")
    }
  }

  function primaryAction() {
    if (pending) return
    if (confirmRevoke && link) void update({ method: "DELETE", token: link.token })
    else void update({ method: link === null ? "PUT" : "GET" })
  }

  function requestRevoke() {
    setCopied(false)
    setError("")
    setConfirmRevoke(true)
  }

  const actionLabel = confirmRevoke ? "Revoke link" : link === null ? "Create public link" : "Try again"

  return (
    <>
      <button className="share-control" onClick={show} aria-haspopup="dialog">
        <Icon name="share" /> Share
      </button>
      <dialog ref={dialog} className="share-dialog" aria-labelledby={titleID}>
        <header className="share-dialog-heading">
          <div>
            <h2 id={titleID}>{confirmRevoke ? "Revoke public link?" : "Share artifact"}</h2>
            <p>{artifact.title}</p>
          </div>
          <button
            className="icon-button share-close"
            aria-label="Close share dialog"
            onClick={() => dialog.current?.close()}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="share-dialog-body">
          {confirmRevoke ? (
            <p>The current link will stop working.</p>
          ) : link === undefined ? (
            pending && <p role="status">Checking link…</p>
          ) : (
            <>
              <div className="share-access">
                <span className={`share-access-icon${link ? " public" : ""}`}>
                  <Icon name={link ? "globe" : "lock"} />
                </span>
                <div>
                  <strong>{link ? "Anyone with the link" : "Private"}</strong>
                  {!link && <p>{artifact.type === "text/html" ? "Includes embedded images." : "Anyone with the link can view this artifact."}</p>}
                </div>
              </div>
              {link && (
                <>
                  <button className="share-link" aria-label="Copy link" autoFocus onClick={() => void copy()}>
                    <span className="share-url">{link.url}</span>
                    <span className="share-copy-action">
                      <Icon name={copied ? "check" : "copy"} />
                      {copied ? "Copied" : "Copy"}
                    </span>
                  </button>
                  <span className="share-copy-status" role="status">{copied ? "Link copied" : ""}</span>
                </>
              )}
            </>
          )}
          {error && <p className="share-error" role="alert">{error}</p>}
        </div>
        <footer className="share-dialog-footer">
          {link && !confirmRevoke ? (
            <>
              <button className="share-revoke" onClick={requestRevoke}>Revoke link</button>
              <a className="share-open" href={link.url} target="_blank" rel="noreferrer">
                Open link <Icon name="open" />
              </a>
            </>
          ) : (
            <>
              <button className="share-control" disabled={confirmRevoke && pending} onClick={() => {
                if (confirmRevoke) {
                  setConfirmRevoke(false)
                  setError("")
                } else dialog.current?.close()
              }}>
                {confirmRevoke ? "Keep link" : "Cancel"}
              </button>
              <button
                className={`share-primary${confirmRevoke ? " destructive" : ""}`}
                aria-disabled={pending}
                onClick={primaryAction}
              >
                {pending && link === undefined ? "Checking…" : actionLabel}
              </button>
            </>
          )}
        </footer>
      </dialog>
    </>
  )
}
