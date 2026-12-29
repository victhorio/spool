# Spool CLI

Run the CLI from a Spool checkout with Bun 1.5.0. It connects to Spool's
[background service](client-setup.md), which holds the archive credentials.
OpenCode does not need to be running for archive operations.

```sh
bun install --frozen-lockfile
```

If the CLI reports `daemon_unavailable`, check the service and its log.

Each command takes one JSON object on stdin and writes one JSON result on stdout.
A failure exits nonzero and returns `{"error":{"code":"…"}}`, with additional
fields when available. The explicit `--help` option prints usage.

## Search and read

`find`, `search` and `read` allow up to 15 seconds for the HTTP request and
response body. If that deadline expires, the CLI exits nonzero with
`{"error":{"code":"reader_timeout"}}`.

```sh
bun run spool find <<'JSON'
{"query":"schema migration","repository":"github.com/owner/repo"}
JSON

bun run spool search <<'JSON'
{"session":"0/39501","query":"rollback"}
JSON

bun run spool read <<'JSON'
{"session":"https://spool.example.com/sessions/0/39501#12"}
JSON

bun run spool read <<'JSON'
{"session":"0/39501","start":12,"include_details":true}
JSON
```

- `find` discovers sessions by conversation, delegation, and compaction. It
  returns session references, machine names and direct evidence links. All fields
  are optional: `query`, `repository`, and `limit` (default 10, maximum 50).
- `search` finds matches within one session. It requires `session` and `query`.
  Optional fields are `include_tools`, `revision` and `limit` (default 20,
  maximum 100).
- `read` returns conversation text with short activity markers. Use
  `"include_details": true` for the stored rendering or available details for
  raw-only records, including tool calls and output. It
  requires `session` and accepts `revision`, `start` and `end`. To read a
  specific entry, pass `entry` with `revision` instead. Use a hit's URL or
  `read_cursor` for the exact passage. The range is
  one-based and inclusive. With no range, it reads the linked message or
  message 1. Supply the string `revision` from a search result to read that
  version or receive `session_changed` if the archive has moved on.

`session` accepts a Spool reference, a native ID, a source-qualified ID, or a reader link
from the configured URL. For an `ambiguous_session` error, choose the right
reference from `error.candidates`. To continue any retrieval page, call the
same command with only `{"cursor":"…"}` using the returned `next_cursor`.
To jump to a match inside a long message, pass its URL as `session`, or its
`read_cursor` as the sole `cursor` argument to `read`. Both select the same
passage and starting offset.
See [Agent retrieval](retrieval.md) for matching and pagination rules.

## Save a transcript

```sh
bun run spool save <<'JSON'
{"session":"0/39501","revision":"12","path":"./transcript.ndjson"}
JSON
```

Omit `revision` to pin the latest accepted capture when the save starts.
Omit `path` to save in a private temporary directory. The CLI verifies the
full stream before publishing the file, refuses to overwrite an existing
destination, and prints a receipt. `renderings_without_capture_digest` counts
historical renderings that the archive cannot check against capture. The
archive keeps current revisions only.

## Send a message

`spool send` now returns `sender_unverified`. Supplying a `from` ID on stdin
cannot prove that the command is running in that session. Use the reader to send
a message as the owner, or `spool_send_message` from an OpenCode session or a
live Spool-managed Antigravity session. The daemon verifies the agent's return
route before forwarding the request. This is an application-level check for
supported tools, not isolation from other processes running as the same OS user.
