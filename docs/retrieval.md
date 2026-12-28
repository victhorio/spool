# Agent retrieval

The plugin registers `spool_find_sessions`, `spool_search_messages`,
`spool_read_messages`, and `spool_save_transcript`. They don't call a model. The
bundled `searching-sessions` skill tells agents how to use them. Registering
tools does not change agent permissions: an agent whose configuration doesn't
allow them, such as Explore by default, still can't use them.

## Search

Archive-wide discovery searches title, session ID, visible speech, and
recognized delegation and compaction events at any age. Queries are up to 16
case-insensitive literal terms. All terms must occur in one title, session ID,
the visible spans of one message, or one event. `%`, `_` and punctuation are
literal. A completed delegation call and a later report are separate facts;
neither implies all child work has stopped.

Use `spool_search_messages` after selecting a session. Add
`include_tools: true` to include its tool inputs and outputs alongside speech
and timeline events. Reasoning and inline binary data are never searched.

Terms may occur in different speech or tool spans of one message. The excerpt
stays within the first span containing the first term, checking speech before
tool evidence. Archive-wide search uses a trigram prefilter and then checks the
actual spans. Both scopes derive matches from the archived original.

An archive-wide or scoped timeline match points to the evidence entry at the
returned revision. `part`, when present, is the zero-based part in the original
record. The passage kind distinguishes tool output from a delegation event at
the same part. Pass `read_cursor` or the result's URL to read the passage
starting at the excerpt. Offsets are UTF-8 bytes within that passage.
The reference also pins the exact passage text. Rebuilding an identical
passage keeps its citation valid; changing that text returns `passage_changed`
even when the archive revision is unchanged.

## Read

The read tool and CLI return visible speech and typed activity from the
archive timeline by default. Tool inputs and outputs aren't included until
requested.
Older projections can indicate tool use without naming the tool. Messages
without prose keep their role, index, ID and link.

Pass `include_details: true` to the tool or CLI to read the stored rendering,
including tool evidence and any rendered reasoning. For raw-only captures it
shows the archive's speech, events, and available tool text. Inline binary data stays out of agent
reads. Direct HTTP clients get full text when `include_details` is omitted;
send `false` to read just the conversation. A cursor by itself continues the
view that issued it, including older full-text cursors. If part of a range is
still being indexed, the read returns the available prefix. Continuing at the
first pending entry returns `timeline_pending` until that entry is ready.

Every tool result is at most 24 KiB, because it lands in the agent's context.
A page may hold fewer results than its limit, and a large message continues
across pages rather than being truncated. Cursors are stateless, versioned
binary tokens. Search and read cursors pin the session's revision. If it
changes between pages, continuing returns `session_changed`. Continuations
inside derived text also return `passage_changed` if the text changed.
`offset_bytes` and
`total_bytes` refer to the selected text alone, independently of activity hints.

Find reports archive-wide `coverage` counts, which are not match counts.
Timeline projection runs after capture. Scoped search returns available
matches, with `coverage.pending` if entries are still queued and
`coverage.incomplete` if entries or requested tool details could not be
indexed. A pinned read can return `timeline_pending` while its passage is
being rebuilt. A repository filter excludes sessions without a known repository.

Short queries have a separate read-only Postgres connection, so an exhaustive
short search can't occupy the regular discovery connection. Scoped search
uses another connection. Search requests wait at most half a
second for a connection. Machine search has a four-second server deadline
including authentication. PostgreSQL bounds each search statement to three
seconds, so a statement started late can finish cleaning up after the HTTP
deadline. Transcript and artifact reads use the ordinary archive read pool.

## Session references

Use the `session` returned by Spool, for example `0/39501`. Copy both numbers
and the slash. The reference identifies one source and native session ID in
this archive, even if another machine archives the same ID. Discovery reports
the machine alias or UUID separately as `machine`. A reference can exist
before capture. Purging a session leaves its reference reserved.

Existing links, OpenCode session IDs, Antigravity conversation UUIDs, and
references prefixed by a machine alias or source UUID still work. A bare ID
that matches several sources returns `ambiguous_session` with qualified
candidates. Use one of those candidates to select the right copy.

The plugin and CLI request compact references automatically. Direct HTTP
clients can append `?refs=short` to `/v1/agent/discover`, `/v1/agent/search`
and `/v1/agent/read`. Without it, responses use native IDs for compatibility.
Both formats work as inputs.

Discovery links carry the same opaque passage token as
`read_cursor`. Ordinary entry links name `entry` and `revision`. A stale
citation fails instead of reopening the same ordinal in a different revision.
Older `{url}/sessions/{reference}#{index}` links still
refer to the latest position. Tools also accept a reader link as `session`.
When known, `parent_session` refers to the parent, which may not have been
archived. Discovery can also report a separate `fork_session` for the source
of copied history.

## Save a transcript

`spool_save_transcript` saves one selected session to a private file on the
invoking machine and returns its path and revision. Supply `revision` to require
the current archive to match a citation. The NDJSON file contains ordered exact
original JSON records (including captured inline attachments), stored renderings
and spans where available, and a manifest with a SHA-256 footer covering the
preceding LF-delimited lines. The server checks original records against their
capture digests. New projected records also have a digest over the rendering
and its spans. Each exported record reports `rendering_verified`: `true` when
that digest matches, `false` for historical renderings without one, and `null`
when the record has no stored rendering. The save command verifies completeness,
order, and the stream digest before publishing the file and reports how many
renderings lack a capture digest. A revision change, a digest mismatch, or an
interrupted download fails the save. Rebuilding the timeline does not change
the exported bytes. The manifest and save receipt identify the session by
source UUID and native ID, regardless of which reference you used.

The manifest identifies `spool.transcript.v2`. Small fields are inline. A
large field is an object `{"chunks": N}` followed by `N` JSON strings or span
arrays on separate lines. For the manifest, the only such field is `info`.
For a message, consume chunks in `original`, `rendering`, `conversation_spans`,
`tool_spans` order, joining strings or concatenating arrays. A line, including
its LF, is at most 256 KiB; the digest includes the chunk lines.

## Repository identity

Sessions are grouped by Git repository, so agents can search a project's
history across machines and clones. The collector reads the directory the
session ran in, not the plugin's current Location, and uses its `origin` remote,
the sole remote if there is no `origin`, or the one `repositoryRemote` names.
Anything ambiguous supplies no identity rather than guessing.

Remote URLs normalize to `host[:port]/path`, so SSH and HTTPS forms of
`github.com/owner/repo` match. GitHub paths are case-insensitive; others keep
their case. Local remotes supply no identity, and no network, GitHub API or SSH
alias resolution is involved. Worktrees and clones therefore group together;
forks, renamed remotes and transferred repositories don't.

Once known, a session's repository is never cleared by failing to discover it,
such as after its worktree is deleted: the plugin keeps it in the checkpoint,
and the server keeps it when an upload has none. A discovered repository can
replace it. Directory names are never used to guess a repository.
