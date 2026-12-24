# Agent retrieval

The plugin registers three read-only tools that search the central archive
across machines: `spool_find_sessions`, `spool_search_messages` and
`spool_read_messages`, served by `/v1/agent/*`. They don't call a model. The
bundled `searching-sessions` skill tells agents how to use them. Registering
tools does not change agent permissions: an agent whose configuration doesn't
allow them, such as Explore by default, still can't use them.

## Search

Queries are up to 16 literal terms, matched case-insensitively as substrings;
all terms must occur in one title, session ID or message. There is no query
language: `%`, `_` and punctuation are literal. Search covers user and
assistant text by default, and tool inputs and outputs with `include_tools`.
Reasoning and inline binary data are never searched.

Terms may occur in different spans of one message. The excerpt stays within
the first span containing the first term, checking conversation spans before
any tool spans. Matching uses trigram indexes on the searchable projections.
Search can return excerpts without opening the stored details.

The match's `read_cursor` starts at the excerpt. Ordinary search counts bytes
in the conversation, including one newline between spans. With `include_tools`,
the cursor points into the full rendering, even when the excerpt is prose.

## Read

The read tool and CLI return user and assistant prose by default. The first
chunk of a message can include up to six distinct activity hints such as tool
names, failures and attachment names. Failures take priority when the sample
fills up. Tool input previews are omitted.
Older projections can indicate tool use without naming the tool. Messages
without prose keep their role, index, ID and link.

Pass `include_details: true` to the tool or CLI to read the full text, including
tool evidence and any captured reasoning. Inline binary data stays out of agent
reads. Direct HTTP clients get full text when `include_details` is omitted;
send `false` to read just the conversation. A cursor by itself continues the
view that issued it, including older full-text cursors.

Every tool result is at most 24 KiB, because it lands in the agent's context.
A page may hold fewer results than its limit, and a large message continues
across pages rather than being truncated. Cursors are stateless, versioned
binary tokens (`server/src/page.rs`) that every Spool listing uses. Search and
read cursors pin the session's revision: if it changes in between, continuing
returns `session_changed` rather than mixing two versions. `offset_bytes` and
`total_bytes` refer to the selected text alone, independently of activity hints.

Find reports archive-wide `coverage` counts, which are not match counts. A
repository filter excludes sessions without a known repository, so it doesn't
cover a project's history exhaustively.

Find and message search share one dedicated read-only Postgres connection.
They wait at most half a second for it and have a four-second server deadline
including authentication. PostgreSQL bounds each search statement to three
seconds, so a statement started late can finish cleaning up after the HTTP
deadline. Transcript and artifact reads use the ordinary archive read pool.

## Session references

Spool keeps OpenCode session IDs and Antigravity conversation UUIDs. When
several live sources archive the same ID, qualify it with the source's
alias or UUID, such as `work-m5/ses_…`. Results use the shortest unambiguous
reference, and the reader's links use the same references. A bare ID that
matches several sources returns `ambiguous_session` with qualified candidates,
never an arbitrary copy. A qualified reference or cursor keeps naming its source
even if another copy of the ID is archived later.

Results link to the reader as `{url}/sessions/{reference}#{index}`, using the
reader URL the plugin sends in the `Spool-Reader-URL` header. Tools also accept
such a link as `session`. When known, `parent_session` is a source-qualified
reference to the parent, which may not have been archived.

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
