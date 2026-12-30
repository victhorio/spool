import { useCallback, useId, useRef, useState, type RefCallback } from "react"
import { ArchiveError, request } from "./api"
import { artifactHref, type ArtifactPage } from "./artifact"
import "./artifact-share.css"
import { Icon } from "./icons"

type Action = { method: "GET" | "PUT" } | { method: "DELETE"; token: string }
type Link = { token: string; url: string }

const errors: Record<Action["method"], string> = {
  GET: "Couldn’t check this page’s link. Try again.",
  PUT: "Couldn’t create a link. Try again.",
  DELETE: "Couldn’t revoke the link. Try again.",
}

export function ArtifactShare({ artifact, page, onChange, rememberFocus }: {
  artifact: string
  page: ArtifactPage
  onChange: () => void
  rememberFocus: RefCallback<HTMLElement>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const setDialog = useCallback((node: HTMLDialogElement | null) => {
    if (!node) return
    dialog.current = node
    const restoreFocus = rememberFocus(node)
    return () => {
      if (restoreFocus) restoreFocus()
      dialog.current = null
    }
  }, [rememberFocus])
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
      const response = await request(`/api${artifactHref(artifact, page.page_id)}/share`, method === "DELETE" ? {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: action.token }),
      } : { method })
      const { share }: { share: Link | null } = await response.json()
      setLink(share)
      setConfirmRevoke(false)
      if (method !== "GET") onChange()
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
      <button ref={rememberFocus} className="share-control" onClick={show} aria-haspopup="dialog" aria-label="Share"
        data-artifact-action="share" data-tip="Share">
        <Icon name="share" /> <span>Share</span>
      </button>
      <dialog ref={setDialog} className="share-dialog" data-artifact-action="share" aria-labelledby={titleID}>
        <header className="share-dialog-heading">
          <div>
            <h2 id={titleID}>{confirmRevoke ? "Revoke public link?" : "Share page"}</h2>
            <p>{page.title}</p>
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
                  {!link && <p>Anyone with the link can view this page and its referenced attachments.</p>}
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
              <button className="share-cancel" disabled={confirmRevoke && pending} onClick={() => {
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
