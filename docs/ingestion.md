# Ingestion

Spool stores the latest successful capture of each session. It is eventually
consistent. Deleting a session locally keeps its archive. OpenCode captures
use settled exports, so a committed undo replaces the archived contents once
captured. [Antigravity CLI](#antigravity-cli) capture is optional.

The Blood daemon owns enumeration, export, content hashing, retries and
checkpoints. The server authenticates, validates the upload and writes it
atomically. OpenCode message bytes are preserved: `jsonb` rejects valid escaped
NUL strings and changes formatting.

## Transcripts

Each message keeps its original ID and position. Two views share the same
snapshot and revision:

- **Timeline.** The archive derives ordered speech, delegation, compaction,
  and activity from the accepted original. The reader and discovery use this
  view. Scoped search can also match tool passages derived from the same original.
- **Evidence.** The original export includes captured file data. The reader
  can open any archived message without contacting the source. Historical
  captures may also include a stored text rendering.

`info.parentID` identifies a parent in the **same source**. Children can arrive
before their parent or survive its purge. A fork reference alone doesn't
establish parentage. Updating a snapshot replaces its lineage atomically with
its other metadata.

### Stored details

The [storage setting](deployment.md#compressed-details) only
affects the server. Each message has one evidence location:

- `payload` (PostgreSQL `json`) and `retrieval_text` (text).
- `detail` (`bytea`): version byte `1` followed by one checksummed Zstd
  frame at level 3. The decoded bytes are the original JSON, the complete
  UTF-8 rendering, then the JSON byte length as a little-endian `u32`.
  The frame declares its content size. Decoding bounds it by the 64 MiB
  upload limit plus four bytes and checks the split against the 16 MiB
  archive limit. PostgreSQL can move the value out of line without trying
  to compress it again.

All layouts keep `payload_hash` over the original JSON. Historical records
with a stored rendering may also have a rendering digest. Current captures
store originals in `payload`. Their derived agent view lives in the timeline
and does not change their verified export. Reorders and metadata-only updates
leave existing evidence intact.

Reading one packed detail decodes the JSON and rendering together. To bound
repeated work on paged agent reads, pairs larger than 512 KiB before compression
stay plain. Each detailed agent page budgets 1 MiB of decoded frames, always
allowing the first message to make progress.

## Sources and tokens

A source is one independent session store, such as OpenCode or Antigravity CLI.
Give each store its own token, even on the same computer, and keep it across
restarts. Never copy a token into a second store: revisions fence stale uploads
from one store, but cannot decide which of two diverging stores should win.
Imported session IDs in different sources remain separate archives.

A token is `spool_v1.<source-uuid>.<secret>`; only the secret's SHA-256 is
stored. Any valid token may read the whole archive, but cannot administer it.
Operator commands for sources, session purge, timeline rebuild, evidence
unpacking and artifact purge use direct database access, not a public endpoint.
Revoking a source cancels pending messages and starts to and from that
source and clears their payloads. Work already offered to the daemon may
have run; its receipt reports `uncertain` until the receipt expires.

A source may have an alias such as `work-m5`. Discovery shows the alias as
`machine`, and it can qualify a native session ID. Aliases are globally
unique and permanent: they cannot be renamed,
cleared or reused, even after revocation. Spool registers the configured alias
at startup.

### Device login

A machine without a token gets one through device login, modelled on RFC 8628;
`bun run install-plugin` runs it when the token file is missing. The machine
requests a code for an alias, the owner types the code at `/device` in the
reader and approves it, and the machine collects a new token exactly once.
The page never takes a code from a link, so a link someone else sends cannot
pose as the owner's own request. Only a hash of the device code is stored, and
the token exists only in the collection response.

## Snapshots

The daemon uploads a session's whole message order, with the bodies of new or
changed messages, against the revision it last saw (`base_revision`, null to
create). Every acceptance advances the revision, even when nothing changed, so a
newer confirmation fences an older observation. On 409 `revision_conflict` the
daemon discards its capture and digest baseline, learns the current revision and
exports again; it never relabels an old payload with a new revision. Lost
acknowledgements recover the same way, so no upload ledger or durable queue is
needed.

The daemon sends original records and repository identity. The archive builds
the timeline and search index asynchronously from those records. Repository
identity is kept unless an upload supplies a new
nonempty one, so a collector that loses its checkpoint cannot erase a known
association.

The daemon limits each snapshot upload to 16 MiB. An OpenCode session can
grow past that size: the daemon reads large transcripts in pages and verifies
that OpenCode's durable sequence stayed the same across the read. If a local
checkpoint is missing, the daemon can recover the hashes of the archived
records for that source. If the changes themselves cannot fit in one upload,
the last accepted snapshot stays in place.

## Capture

OpenCode capture uses one global event stream; there is no periodic audit.
Startup and reconnect compare local sessions with the archive's inventory
and queue only missing, changed or mismatched ones. Reconciliation checks a
small checkpoint header before reading the per-message hashes. The daemon
coalesces events per session and interleaves live captures with backfill.
Other sessions can advance while a capture waits to retry.
A capture exports and hashes
the session but uploads only when its info, message order, messages or
repository changed. Captures run one at a time per source, independently of
delivery or the OpenCode plugin.

`/spool-repair` in OpenCode queues a full audit of both configured sources,
re-exporting them and rechecking Git identity, for edits that produced no event.
It cannot recover a session already deleted locally or resurrect a purged one.

Logs carry IDs, counts and fixed codes, never transcripts, credentials or raw
error text.

### Antigravity CLI

The [Antigravity integration](client-setup.md#optional-antigravity-cli-integration) scans
`~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript_full.jsonl`
on startup and checks for changes every two minutes. The compact log shortens
tool output. `history.jsonl` supplies a workspace when its entries for that
UUID agree. A missing workspace leaves the session searchable without a
repository. Spool reads the logs independently of OpenCode.

`antigravity.v1` keeps the native conversation UUID. The first prompt supplies
the title. Model responses contain their tool calls, paired with results by
step index so parallel completions can arrive out of order. A replacement
user step after a rewind supersedes the old branch. The collector omits
`thinking`, prompt metadata and external attachments. Tool output may
contain file contents. Archived messages use the same reader and search
projections as OpenCode, with tool evidence searchable on request.

The collector rereads changed logs in full, up to 16 MiB. It captures through
the last completed reply, error or interruption. A partial line, a file
changing during capture or an invalid record leaves the last good snapshot in
place. A later change or `/spool-repair` triggers another attempt.

The server checks each update against the archived messages. Their contents
must stay unchanged and in order up to the first replacement user message identified
by the collector in `rewinds`. This protects the archive if a log is cut short
at a complete turn, even after local checkpoints are lost. When two collectors
encode the same record differently, Spool keeps the earlier evidence bytes.
If compaction or
an in-place rewrite removes earlier history without an explicit rewind, the
server rejects the update (`422`) and retains the previous snapshot. Only
history still present in the log is available for initial backfill.

## Purge

`spool-server session purge <source-uuid> <session-id>` deletes a session's
content and the artifacts it created, leaving a tombstone that rejects future
uploads with 410. It also cancels pending deliveries sent by or addressed to
that session and clears their prompt text. Spool keeps short-lived receipts
so retrying the same request cannot submit it again. Work already handed to
OpenCode cannot be recalled. Backups and WAL keep old content until
they expire.
