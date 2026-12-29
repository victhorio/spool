# Reader

The reader opens to recent artifacts with HTML pages in the [artifact library](artifacts.md#personal-library).
The artifact link opens its first page. A direct link at
`/artifacts/{artifact_id}/pages/{page_id}` opens that page and shows its siblings
in the order they were added. A one-page artifact has no page navigation.
Search groups matching pages and attachments under the artifact. Open a match
to read its page or download its file.
Choose **Sessions** to browse conversations. Sessions are listed recent-first, with
optional project grouping. You can filter by source and search the archive timeline,
titles, directories and source labels. A session opens at
`/sessions/{reference}`, using the same [session
reference](retrieval.md#session-references) as the agent tools, at its latest
messages. Message links generated in the transcript pin the source entry and
revision; older links such as `#12` still open the latest message at that position.
The conversation opens with prompts, visible replies and progress, delegation,
and compaction events. Routine tool activity, reasoning, attachments, and
miscellaneous context appear as compact disclosures. Expanding a detail
loads the original message from the same source and archive revision. If the
session changed in the meantime, reload to see its latest details.
Search within a selected transcript to include tool evidence. Following a hit
opens the matching part with messages around it and keeps any unsent draft.
**Download transcript** verifies the count and digest of the selected revision
before saving its NDJSON file. The file identifies historical renderings that
were archived without capture-time digests. The CLI and agent use the same checks.
Related sessions stay on their original source. A child links back to its
parent, a fork links to its origin, and a parent can show up to eight recent
archived children.
In transcripts, HTML is inert, remote images aren't loaded, and Markdown is sanitized.
The artifact library has searchable Recent, Favorites and Shared views. Star an
artifact from the list or any of its pages. Shared shows an artifact when at
least one page has an active public link.
[Artifact retention](artifacts.md#retention) is automatic. Expired links
still show the artifact's provenance and link to its original session when
known. The reader also approves [device
logins](ingestion.md#device-login), and [messages](messages.md) reachable sessions.
Independently opened Antigravity sessions and sessions Spool no longer controls
remain readable without a message box. Use **Share** on the selected page to
create or revoke its [public link](artifacts.md#public-links).

## Access

On the reader hostname, Cloudflare Access protects the archive; `/v1/*` uses
machine authentication and `/healthz` is public at the origin. The optional
public share hostname serves shared pages and their bound attachments. See
[deployment](deployment.md). Railway's origin can be reached without passing
through Cloudflare, so the server verifies the Access assertion itself on every
reader request, against the team's signing keys, issuer and the application's
AUD tag. `serve` enables the reader only when both `ACCESS_ISSUER` and
`ACCESS_AUD` are set, and fails to start if only one is.

Archive reads use a separate two-connection pool whose transactions default to
read-only. That prevents accidental writes; it is not a privilege boundary.
Archive-wide discovery and scoped evidence search use separate connections.
The reader API also rejects cross-site requests, and when an Access session
expires, the page reloads to follow Cloudflare's login redirect.

Session metadata stays opaque JSON because archived documents can contain
escaped NUL. The reader uses derived title and activity columns where
available, with a fallback for captures that predate those columns.

## Transcript pages

`GET /api/sessions/{reference}` returns raw transcript pages. The reader
opts in with `?view=timeline`: projected rows return `role` and ordered typed
items. A search link opens a bounded window around the cited evidence and
puts the verified excerpt in view beside its message or part. Message links
open the entry at the specified archive revision. Keeping Markdown spans separate
prevents an unfinished code block from swallowing the next reply. The outline
is the compatibility response for `?view=conversation`; it is also used while
older entries await timeline projection. Results, reasoning, and file contents
load on expansion. When a message has too many activity markers, the remaining
activity is available in the original. Citations to omitted tool parts still
show the verified excerpt beside the message.

Transcript pages also have an 8 MiB work budget for messages, estimated
before loading bodies. A single large message can exceed it. Follow
`earlier_cursor` or `later_cursor` even if the page is shorter than requested. Two permits
bound concurrent page and detail reads through response streaming.

`GET /api/message-detail` names the source UUID (`source`), native session ID
(`session`), archive `revision`, and one-based `index`. Disclosures in the
same message share the request. When the archive changes, reloading the
session keeps the resolved source and any unsent draft. The `{}` link opens
the original archived JSON. If a projected label disagrees with the original,
the reader offers that link instead of attributing output to the wrong part.
