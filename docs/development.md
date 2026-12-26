# Local development

Requires Docker with Compose, Rust, Bun, OpenCode, and Blood 0.0.22. The daemon
builds with Clang and links macOS system libcurl. The harness runs the installed
OpenCode with isolated state and credentials.

## Sandbox

`bun run local:up` starts PostgreSQL and the release service image in containers,
provisions a source, and runs the daemon and OpenCode with the local plugin. It prints the
endpoints and state directory; Ctrl-C or `bun run local:down` stops it and keeps
its database volume. Restart it after changing plugin code: like the validation
scripts, it packs the plugin and loads the unpacked package, so it sees only the
package's `files`, as an installation does.

Everything OpenCode would read or write, including HOME, XDG paths, config and
checkpoints, lives under `.local/dev/`; it gets no model keys, personal config or
credentials, and model downloads and updates are disabled. `dev/fixtures.ts`
seeds synthetic conversations through the import API without model calls.
`dev/stack.ts` lets scripts provision more sources, run operator commands and
query the isolated database.

Compose caps the database at 1 GiB: concurrent 64 MiB projected uploads
exhausted an earlier 256 MiB cap, so wire limits are not a memory budget.

A local copy of the production archive is useful for previewing the reader.
Treat it as private data, not a fixture, and never expose its PostgreSQL beyond
loopback.

## Validation

`bun run daemon:validate` checks that the daemon starts cold OpenCode and
receives a remote task with zero Locations loaded. It also checks Antigravity
without OpenCode, tool calls from the packaged plugin, and verified export
through the daemon socket.

`bun run validate` builds a fresh sandbox and drives the daemon, HTTP,
release container and PostgreSQL through capture scenarios such as undo,
conflicts, lost acknowledgements, outages and purge, using a local fault proxy.
It runs the Rust tests against that database and repeats ingestion and
retrieval with compressed writes enabled. Only the missed-event fixture
writes OpenCode's private SQLite directly, to simulate an
edit without events. Failed or interrupted runs keep logs under the printed
`.local/` path. Synthetic Antigravity logs exercise backfill, sparse updates,
rejected truncations and rewrites, rewinds, search and read-only delivery.

The Rust PostgreSQL tests run only when `SPOOL_TEST_DATABASE_URL` points at a
disposable PostgreSQL superuser; each test creates and drops its own database.

`bun run retrieval:validate` checks repository capture with real Git checkouts,
worktrees and clones, and runs the actual General agent loop through skill
loading and the retrieval tools with a scripted model. It verifies schemas,
permissions and evidence delivery from original-only captures. Two
isolated OpenCode hosts exercise remote starts, immediate follow-ups and
replay after a lost acknowledgement and restart. The script controls the
model's choices.

`bun run web:validate` enables compressed fixture writes, builds the reader
and runs Playwright in installed Google Chrome with a disposable profile,
a synthetic archive and a synthetic Access team (`dev/access.ts`).
Screenshots and traces go to `.local/web-artifacts/`.

`bun run timeline:validate` tests historical discovery, raw-only backfill,
passage and continuation identity across rebuilds, partial tool coverage, and
exact exports near capture limits. It also restores a PostgreSQL dump, checks
that new revisions cannot reuse discarded citations, and verifies capture and
export with projection paused.

### Measuring transcript storage

`bun dev/measure-details.ts` builds the release server and compares two fresh
PostgreSQL archives, first plain and then compressed. Run on a quiet machine.
The fixture uses the plugin projector on 2,200 deterministic messages with
Unicode, escaped NUL, reasoning, tool logs and inline files. Both runs check
the original JSON bytes and compare the reader's conversation pages with
the view derived from the original messages. They interleave 100 sparse edits,
400 single-message detail requests and 200 tool searches. After recording
storage, both runs also reconstruct a long Unicode rendering with a 3 MB
attachment through successive agent reads. The script checks that this
message stays plain even when compression is enabled.

Compare `totalMiB` after vacuum (includes indexes) and `tableMiB` (includes
TOAST). The other measures are WAL generated, initial upload time, server
process CPU during uploads from `ps`, and local HTTP p95 latency in milliseconds.
CPU resolution depends on the platform; it excludes PostgreSQL.

#### Why one frame per message

In a PostgreSQL 17 prototype using the same messages and indexes before
adding tool previews, native compression took 50.61 MiB. Separate level 1
Zstd frames for the export and rendering took 44.04 MiB; pairing them took
39.59 MiB. At level 3 the pair took 37.56 MiB. Storing just the gaps in the
rendering alongside the export took 36.67 MiB, but would require search
columns and spans to recover the rendering. The self-contained pair keeps
recovery independent of search.

One local run of the release server with previews and checksummed frames
packed 2,196 messages. Four pairs exceeded 512 KiB and stayed plain.

| Measure | Plain | Paired, level 3 |
| --- | ---: | ---: |
| Messages including indexes | 50.70 MiB | 40.95 MiB |
| After 100 sparse edits | 51.54 MiB | 41.41 MiB |
| Initial upload WAL | 295.97 MiB | 285.47 MiB |
| Server CPU during uploads | 120 ms | 140 ms |
| Sparse edit p95 | 6.60 ms | 6.68 ms |
| Single-message detail p95 | 0.85 ms | 0.91 ms |
| Tool search p95 | 31.84 ms | 31.81 ms |
| Full 67-page agent read | 137 ms | 139 ms |

Browser response bodies across all 11 sessions totaled 19,688,905 bytes raw
and 823,520 bytes in conversation view in both runs. These sizes exclude
subsequent detail requests. Timings are from one local run without other
validation jobs running. They vary with machine load.

The 19% saving applies to fresh message storage on this synthetic workload.
Packing every pair previously saved 26%, but a 67-page agent read fetched a
3 MB frame on every page. Keeping large pairs plain lets PostgreSQL serve
the rendering without fetching the attachment. The 512 KiB ceiling is a
conservative starting point; revisit it with production measurements.

In an earlier experiment, packing all 2,200 rows in place after the edits
generated 393.83 MiB of WAL
and increased allocated storage from 51.56 to 75.07 MiB, even after ordinary
vacuum. We left historical packing out of the release. Check
[recovery headroom](deployment.md#recovery) before restoring plain columns.
