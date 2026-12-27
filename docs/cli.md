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
{"session":"work-laptop/ses_example","query":"rollback"}
JSON

bun run spool read <<'JSON'
{"session":"https://spool.example.com/sessions/work-laptop/ses_example#12"}
JSON

bun run spool read <<'JSON'
{"session":"work-laptop/ses_example","start":12,"include_details":true}
JSON
```

- `find` discovers sessions by conversation, delegation, and compaction. It
  returns source-qualified references and direct evidence links. All fields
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

`session` accepts a native ID, a source-qualified reference, or a reader link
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
{"session":"work-laptop/ses_example","revision":"12","path":"./transcript.ndjson"}
JSON
```

Omit `revision` to pin the latest accepted capture when the save starts.
Omit `path` to save in a private temporary directory. The CLI verifies the
full stream before publishing the file, refuses to overwrite an existing
destination, and prints a receipt. `renderings_without_capture_digest` counts
historical renderings that the archive cannot check against capture. The
archive keeps current revisions only.

## Send one message

```sh
bun run spool send <<'JSON'
{"session":"work-laptop/ses_target","text":"Please summarize the rollback plan.","from":"ses_sender"}
JSON
```

Supply `text` as a nonempty string of at most 64 KiB. Set `from` to the actual sending session's native ID on the source that owns
the token. Spool uses the authenticated source's name and the supplied ID
in the prompt attribution. It checks the ID's format and trusts the caller to
supply the correct session. If you have no sending session, use the reader
for a message from the owner.

The command returns a `request` ID and delivery state. `queued` confirms
acceptance by Spool; `accepted` confirms that OpenCode accepted the prompt.
An offline target returns `session_offline`. To retry uncertain acceptance,
pass the original `request` with the same arguments. See [Messages](messages.md).
