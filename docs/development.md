# Local development

The local sandbox requires Docker with Compose, Bun 1.5.0, OpenCode, Blood
0.0.22, and Clang. The daemon links macOS system libcurl. The harness runs the
installed OpenCode with isolated state and credentials.

Bun installs dependencies, checks types (`bun check`), lints (`bun lint`),
runs unit tests (`bun test`), and builds the reader (`bun run web:build`).
Use `bun fmt <path>` to format specific files.

## Sandbox

`bun run local:up` starts PostgreSQL and the Blood service image in containers,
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

`bun run antigravity:validate` runs the installed Antigravity CLI with a
disposable home and a loopback Gemini fixture. It uses the compiled MCP
executable, two source aliases, and an isolated archive. It pauses capture to
check both directions of delivery, exact sender attribution, and original text.
It then checks CLI owner messages, read-only independent conversations, five
live sessions, permissions in a Git worktree, and a 31-minute daemon clock
advance. It verifies that idle processes retire while a silent turn stays
active, then checks native context after wake without a start receipt.
It drops the first of two follow-up offers while a provider request
is open and checks that the next model step sees both inputs in order.
It also checks legacy settings, receipt replay, scoped replies after a daemon
crash, and recovery after restoring a missing worktree. It requires `agy`
on `PATH`, with the ACP features
from 1.6.5, on Apple Silicon macOS. It does not
need Antigravity credentials. Set `SPOOL_TEST_POSTGRES_BIN`
to a PostgreSQL 17 `bin` directory to use a disposable native PostgreSQL
instead of Docker for this check and `retrieval:validate`.

`bun run validate` builds a fresh sandbox and drives the daemon and packaged
server through capture scenarios such as undo, conflicts, lost acknowledgements,
outages and purge, using a local fault proxy. Only the missed-event fixture
writes OpenCode's private SQLite directly, to simulate an
edit without events. Failed or interrupted runs keep logs under the printed
`.local/` path. Synthetic Antigravity logs exercise backfill, sparse updates,
rejected truncations and rewrites, rewinds, search and read-only delivery.

`bun run retrieval:validate` checks repository capture with real Git checkouts,
worktrees and clones, and runs the actual General agent loop through skill
loading and the retrieval tools with a scripted model. It verifies schemas,
permissions and evidence delivery from original-only captures. Two
isolated OpenCode hosts exercise remote starts, immediate follow-ups and
replay after a lost acknowledgement and restart. The script controls the
model's choices.

`bun run web:validate` enables compressed fixture writes, builds the reader,
and runs Playwright under Bun. It tests Blood in installed Google Chrome with a
disposable profile, a synthetic archive and a synthetic Access team (`dev/access.ts`).
Screenshots and traces go to `.local/web-artifacts/`.

`bun run timeline:validate` tests historical discovery, raw-only backfill,
passage and continuation identity across rebuilds, partial tool coverage, and
exact exports near capture limits. It also restores a PostgreSQL dump, checks
that new revisions cannot reuse discarded citations, and verifies capture and
export with projection paused.

### Blood server

`server-blood/Dockerfile` builds the service and the existing reader and Bun
workers. The runtime image runs as UID 10001 and contains no compiler. Its
entry point starts Nginx on `PORT` (8080 by default). The archive binds a
loopback listener, applies the existing PostgreSQL migrations, and starts serving. Nginx
authenticates large writes before forwarding their bodies. Use the ingress
port for daemon and reader requests. The image exposes the existing operator
commands as `spool-server` and also supports `spool-archive export SOURCE_UUID
SESSION_ID REVISION` for a verified export directly from the database.

Edits to the Blood service can use the native build loop. Install Blood
0.0.22, Clang, and the PostgreSQL, OpenSSL, and libcurl development libraries.
On Debian, use `libpq-dev`, `libssl-dev`, and `libcurl4-openssl-dev`. On Apple
Silicon, put Homebrew's `pg_config` and Clang on `PATH`, install `openssl@3`,
and use the compiler wrapper:

```sh
cd server-blood
mkdir -p ../.local
blood pkg fetch
BLOOD_CC="$PWD/macos-clang" blood test
BLOOD_CC="$PWD/macos-clang" blood build -o ../.local/spool-archive
```

On Linux, omit the wrapper. The prebuilt amd64 Blood compiler needs an
x86-64-v3 build host. `spool-archive serve PORT` runs the service directly on
loopback for local tests. Run `spool-archive migrate` first. Both commands
read `server-blood/migrations/` from the repository root unless you set
`SPOOL_MIGRATIONS_DIR`. Direct `serve` needs `SELECT` on `_sqlx_migrations`
to verify the applied versions and checksums.

The artifact worker extracts references when pages are written and renders
previews and shares. A native server started from the repository root runs
`scripts/artifact-worker.ts` with Bun. To run from another directory, set
`SPOOL_ARTIFACT_WORKER` to the compiled worker's path. To exercise ingress and
the packaged workers, validate the image:

```sh
docker build -f server-blood/Dockerfile -t spool-blood:local .
bun dev/blood-export-validate.ts spool-blood:local
```

The image checks use disposable PostgreSQL, synthetic Access credentials, and
the installed daemon. They upgrade an archive from before session references
and race first captures against lineage updates, uploads, and epoch changes.
They also verify exact exports, pre-body upload admission, page share revocation,
and restart after draining an active upload. A blocked public page lookup leaves
health, private previews, and manifests responsive. The restore test
checks that pinned exports survive a new writer epoch, stale writers cannot
accept snapshots, and invalid origin configuration leaves the epoch unchanged.

### Measuring transcript storage

`bun dev/measure-details.ts` builds the native Blood server and compares two fresh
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

One local Blood run packed 2,196 messages. Four pairs exceeded 512 KiB and
stayed plain.

| Measure | Plain | Paired, level 3 |
| --- | ---: | ---: |
| Messages including indexes | 50.77 MiB | 41.73 MiB |
| After 100 sparse edits | 51.59 MiB | 42.18 MiB |
| Initial upload WAL | 297.13 MiB | 287.56 MiB |
| Server CPU during uploads | 130 ms | 180 ms |
| Sparse edit p95 | 6.83 ms | 7.07 ms |
| Single-message detail p95 | 1.12 ms | 0.96 ms |
| Tool search p95 | 18.67 ms | 18.53 ms |
| Full 67-page agent read | 241 ms | 222 ms |

Browser response bodies across all 11 sessions totaled 19,688,905 bytes raw
and 823,520 bytes in conversation view in both runs. These sizes exclude
subsequent detail requests. Timings vary with machine load.

The 18% saving applies to fresh message storage on this synthetic workload.
Packing every pair previously saved 26%, but a 67-page agent read fetched a
3 MB frame on every page. Keeping large pairs plain lets PostgreSQL serve
the rendering without fetching the attachment. The 512 KiB ceiling is a
conservative starting point; revisit it with production measurements.

In an earlier experiment, packing all 2,200 rows in place after the edits
generated 393.83 MiB of WAL
and increased allocated storage from 51.56 to 75.07 MiB, even after ordinary
vacuum. We left historical packing out of the release. Check
[recovery headroom](deployment.md#recovery) before restoring plain columns.
