# Session browser

The reader lists sessions recent-first, with a source filter and search over
titles, directories and source labels. A conversation opens at
`/sessions/{reference}`, using the same [session
reference](retrieval.md#session-references) as the agent tools, at its latest
messages; `#12` opens message 12, numbered as the tools number messages.
Reasoning, tools, attachments, system context and compaction summaries are
collapsible. The conversation opens with prompts and replies; expanding a detail
loads the original message from the same source and archive revision. If the
session changed in the meantime, reload to see its latest details.
Related sessions stay on their original source. A child links back to its
parent, and a parent can show up to eight recent archived children.
Archived HTML is inert, remote images aren't loaded, and Markdown is sanitized.
The [artifact library](artifacts.md#personal-library) has searchable Recent,
Favorites and Shared views. Star an artifact from the list or its page.
[Artifact retention](artifacts.md#retention) is automatic. Expired links
still show the artifact's provenance and link to its original session when
known. The reader also approves [device
logins](ingestion.md#device-login), and [messages](messages.md) sessions whose
machine is online. The owner can also manage [public artifact links](artifacts.md#public-links).

## Access

On the reader hostname, Cloudflare Access protects the archive; `/v1/*` uses
machine authentication and `/healthz` is public at the origin. The optional
public share hostname serves shared artifacts and their embedded images. See
[deployment](deployment.md). Railway's origin can be reached without passing
through Cloudflare, so the server verifies the Access assertion itself on every
reader request, against the team's signing keys, issuer and the application's
AUD tag. `serve` enables the reader only when both `ACCESS_ISSUER` and
`ACCESS_AUD` are set, and fails to start if only one is.

Archive reads use a separate two-connection pool whose transactions default to
read-only. That prevents accidental writes; it is not a privilege boundary.
Agent session and message searches have their own connection, so they cannot
occupy either of these two connections.
The reader API also rejects cross-site requests, and when an Access session
expires, the page reloads to follow Cloudflare's login redirect.

Session metadata stays opaque JSON: PostgreSQL's JSON operators reject escaped
NUL, which archived documents may contain, so the server interprets metadata in
Rust and the session list scans it per request rather than using an index.

## Transcript pages

`GET /api/sessions/{reference}` returns raw transcript pages. The reader
opts in with `?view=conversation`: projected rows return `role`, separate
`prose` spans and an optional `outline`. Keeping Markdown spans separate
prevents an unfinished code block from swallowing the next reply. The outline
can include an agent name, a context event description or status, filenames,
and short tool input previews such as paths and commands. Results, reasoning
and file contents load on expansion. Older projections group unknown activity
under **Message details**. The reader derives the same view locally for raw
exports that predate projections.

Transcript pages also have an 8 MiB work budget for messages, estimated
before loading bodies. A single large message can exceed it. Follow
`earlier_cursor` even if the page is shorter than requested. Two permits
bound concurrent page and detail reads through response streaming.

`GET /api/message-detail` names the source UUID (`source`), native session ID
(`session`), archive `revision`, and one-based `index`. Disclosures in the
same message share the request. When the archive changes, reloading the
session keeps the resolved source and any unsent draft. The `{}` link opens
the original archived JSON. If a projected label disagrees with the original,
the reader offers that link instead of attributing output to the wrong part.
