# Deployment

Production is one Railway service, `spool`, with Railway PostgreSQL, served at
`https://spool.example.com` through Cloudflare. Railway builds
`server-blood/Dockerfile` from GitHub `main` on every push. The service applies
migrations at startup, then serves on `PORT` (default 8080); Railway checks
`/healthz` at the origin, where it needs no credentials. It needs
`DATABASE_URL`, and `ACCESS_ISSUER` and `ACCESS_AUD` for the reader; without
those two it serves only the machine API.

Delivery polls wait in the server process, so it must run as a single instance.
Operator commands run the same binary with direct database access.

Spool keeps sessions after they are deleted locally, so it may hold their only
copy. Railway backs up the PostgreSQL volume daily, kept 6 days, and weekly,
kept 27 days. Purged and expired content can remain in backups for up to 27 days.

## Cut over the archive server to Blood

Rehearse with the release candidate on a separate Railway project and database.
Use synthetic sessions to verify the packaged build on the deployment architecture,
HTTPS, capture, pinned exports and citations, and delivery. Restore a database
dump, confirm that Rust can serve it, then stop Rust and start Blood at a higher
writer epoch. Keep a tested Blood image available for recovery at the new epoch.

Before switching the live archive, check the stored session IDs for path forms
the Blood router may reject. The following read-only query reports counts
without returning IDs:

```sql
SELECT deleted_at IS NOT NULL AS deleted,
       count(*) FILTER (WHERE session_id ~ '[[:cntrl:]]') AS control_bytes,
       count(*) FILTER (WHERE right(session_id, 1) IN ('.', ' ')) AS trailing_dot_or_space,
       count(*) FILTER (WHERE strpos(session_id, chr(92)) > 0) AS backslashes,
       count(*) FILTER (WHERE strpos(session_id, '/') > 0) AS slashes
FROM sessions
GROUP BY deleted_at IS NOT NULL;
```

If any counts are nonzero, check those ID forms through both capture and reader
routes before switching. For example, a slash inside an ID can pass one route
and fail another.

For the live cutover:

1. Record the active deployment and confirm the Railway service has one replica,
   a `/healthz` health check, and no override of the image entrypoint. Keep
   `DATABASE_URL` and the existing Access and share configuration. Set
   `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=40` for Blood shutdowns.
2. Let in-flight deliveries settle, then stop the Rust deployment and confirm it
   has stopped. Take a final database backup. Record a `SPOOL_REVISION_EPOCH`
   higher than every epoch previously used for this archive, outside PostgreSQL.
   The revision fence does not stop an old server from all other database
   writes or delivery activity.
3. Set `RAILWAY_DOCKERFILE_PATH=server-blood/Dockerfile` and the new epoch
   without triggering a deployment, then deploy the qualified release. Do not
   use Railway's automatic overlap to hand off the live writer.
4. Open a pinned transcript with verified original evidence, run a new daemon
   capture and a delivery, and check signed-in reader access. If sharing is
   enabled, check that a synthetic share and its images stop working after
   revocation. After the new epoch is active, recover with Blood at that epoch.

## Cut over to the Blood daemon

Update the server and machines in one maintenance window. Let in-flight
deliveries settle, then replace the old collector on each Mac following
[setup](client-setup.md). Existing source tokens and archive references
carry over. The old polling, message submission and archive-wide tool search
endpoints are removed. Validate a cold remote start, discovery of its original
messages, and tool access from OpenCode before closing the window.

## Conversation timeline (migrations 15–16)

Stop the previous writer before applying migrations 15–16. Migration 15
holds a write lock on messages while it installs the capture triggers and
queues the existing archive. Deploy the server and bundled reader before
updating the plugin or CLI. The server projects from original records, including
historical rows, and resumes pending work after a restart. The Docker image
includes the projector; when running the binary elsewhere, set
`SPOOL_TIMELINE_WORKER` to the compiled `scripts/timeline-worker.ts` executable.
Check that discovery coverage catches up, then follow a historical result
through its evidence to a verified export. Legacy clients still use the
original search and read endpoints during evaluation.

Rehearse startup, backfill, and concurrent search and capture on a
representative copy with enough database and WAL headroom. A rollback must
keep the writer that maintains archive metadata and rendering digests.
Migration 16 rejects snapshots from older binaries, even if they have the
exact migration files. Keep the citation-aware reader in the fallback:
older assets ignore passage parameters and can open the wrong transcript.
Set `SPOOL_TIMELINE_WORKER` to an empty string to pause the projector;
already-indexed citations, capture, legacy reads, and verified exports stay available.
Verify a write through the fallback, then check its title, passage and export
after restarting the projector.

To requeue a session's timeline or restore missing queue entries without
changing its evidence or revision:

```sh
spool-server session rebuild-timeline "$SOURCE_UUID" "$SESSION_ID"
```

### Restore a database backup

Before accepting writes to a restored database, reserve a new
`SPOOL_REVISION_EPOCH` in the deployment's recovery record, outside PostgreSQL.
Use a number higher than every epoch previously used by that archive;
ordinary deployments start at `0`. Set it for `serve`, `migrate`, and operator
commands that write to the restored archive, and keep it set in subsequent
deployments. Stop the superseded writer before bringing the restored service
online. Existing revisions keep their numbers. New allocations use the new
range, so a link issued after the backup cannot point to a different capture
after recovery. Once activated, the database rejects writers configured for
an older epoch.

Verify an export and follow a pinned link from the backup before resuming
capture. Check that a citation issued after the backup fails rather than
retargeting. PostgreSQL holds all accepted evidence, including packed details.

## Compressed details (migration 14)

1. Before merging, retain a recovery image that writes plain columns and
   includes the exact migrations 13 and 14, lineage maintenance, both read
   formats and the new client options. Rehearse against a separate database:
   upgrade an older archive, add a compressed message, then start the recovery
   image. Follow a tool search cursor issued before the restart, write a plain
   message, and verify the original JSON and full rendering before and after
   unpacking. The previous release fails SQLx migration validation even after
   every row has been unpacked.
2. Follow the [migration 13 steps](#conversation-reads-migration-13) if those
   changes are also pending. Leave `SPOOL_COMPRESS_DETAILS` unset or `0`.
   Migration 14 adds a nullable column and enforces the new layout on writes
   without scanning or converting historical messages. All readers in this
   build support both [layouts](ingestion.md#stored-details).
3. Verify a raw page, a detailed agent read and a tool search on an older
   session. Ensure all old server instances have stopped. Set
   `SPOOL_COMPRESS_DETAILS=1` and restart the service. Submitted projected
   messages with up to 512 KiB of combined JSON and rendering now use
   compressed details, including any re-sent after a checkpoint reset.
   No client update is required for compression.
4. Check a new upload, follow a tool search to its evidence and expand an
   attachment. Leave historical rows in place. Compare storage growth,
   backups, CPU, memory, write latency and detailed read latency over the
   next two to four weeks. A failed decode returns
   `invalid_archive`; investigate the row and recovery copies before proceeding.

### Recovery

To stop compressed writes, set `SPOOL_COMPRESS_DETAILS=0` and restart with the
dual-format readers. Existing packed rows remain readable. Keep the recovery
build available throughout the rollout. Unpacking does not undo migrations.

Only restore plain columns if necessary. First restore a current backup into
a separate service, rehearse the operation and check free space for WAL,
new rows and indexes. Rewriting historical data can increase allocated space
even after vacuum. See the [local measurements](development.md#why-one-frame-per-message).

```sql
SELECT count(*) FILTER (WHERE retrieval_text IS NOT NULL) AS plain,
       count(detail) AS packed,
       count(*) FILTER (WHERE retrieval_text IS NULL AND detail IS NULL) AS unprojected,
       pg_total_relation_size('messages') AS allocated_bytes
FROM messages;
```

With compressed writes disabled, run `spool-server session unpack --limit 100`.
Each transaction locks one message and its session, verifies the checksum
and original SHA-256, then restores both columns without changing revision,
position or search data. `converted` counts committed restorations. Busy rows
are skipped. Invalid rows stay intact and produce a nonzero exit with `invalid`
and `first_error`. Investigate errors before continuing. After an interruption,
rerun the command. Check the packed count above to determine completion;
zero conversions can also mean the remaining sessions were busy.

## Conversation reads (migration 13)

Deploy the server and bundled reader before upgrading the plugin and CLI.
Stop the previous writer before the migration so it can't write snapshots
without maintaining parent IDs. Migration 13 renames `sessions.info_hash`
to `info_sha256` so even a lingering old server fails its writes atomically.
On startup Spool reads existing session
metadata in batches to recover [lineage](ingestion.md#transcripts). A restart
resumes unfinished batches. No historical message bodies need rewriting.

Verify a parent link, a conversation read, and an explicit detail read for
an older session. After updating a plugin, check a new mixed tool and text
message. Older plugins can still capture and request the full transcript.
Keep migration 13 and the lineage and outline writes in a recovery build.
Revert new clients before removing support for their read options.

## Remote model selection (migration 12)

Deploy the server before updating plugins. Migration 12 adds two columns
with defaults compatible with existing rows. Wait for the previous server
to stop before updating either plugin: it rejects the new poll field.
Update the destination first and check for `start_with_model` from the
sending machine. Existing machine consent and default starts carry over.

Keep migration 12 **and the model-aware delivery handlers** in any recovery
build. Older handlers reject upgraded polls and can hand off a queued start
without its requested model. The model-aware server supports both plugin
versions. If reverting plugins, stop new model-specific submissions on all
senders first. Keep destinations online and updated until this count is zero:

```sql
SELECT count(*) FROM deliveries WHERE model IS NOT NULL AND outcome IS NULL;
```

Then downgrade destinations. Check uncertain outcomes before resubmitting.

## Artifact library and remote sessions

Stop old writers before migration 10. It queues existing documents for
image indexing; subsequent writes rely on the new server to update the
index. Migration 11 moves presence out of `sources` and drops the old
polling columns. The previous server binary cannot run against this schema.

1. Before pushing to `main`, prepare a recovery build with both migrations
   and the new indexing, presence and delivery code. Pause new messages and let
   online machines collect pending messages. Stop the previous server before
   migration; allow a brief interruption.
2. Deploy the server. Check the reader, an existing public report with images
   and message delivery to a machine still running the previous plugin.
3. Keep the previous plugins running until pre-migration messages have been
   acknowledged or reached their ten-minute deadline. They may already have
   been prompted, so the new protocol won't replay them. Check the target
   session before resending anything.
4. Update the plugin on both machines. Allow [remote starts](client-setup.md#allow-remote-opencode-starts)
   on trusted destinations. Check discovery from the sending machine.

[Artifact expiration](artifacts.md#retention) runs automatically after
reference backfill, even on a server without a reader. Existing documents get
60 days of grace from migration 10. Verify reader access so the owner can
open and favorite new documents before the first 48 hours elapse.
`spool-server artifact sweep --dry-run` previews the next batch. Expiration
keeps private metadata at the original link.

## Cloudflare and Railway

- The `example.com` zone has a proxied `spool` CNAME to the target Railway shows
  for the custom domain, plus Railway's `_railway-verify.spool` TXT record.
  SSL/TLS mode is **Full**; Railway does not support Full (Strict) here.
- Bot Fight Mode stays off so machine uploads are not challenged. Session
  uploads (at most 64 MiB) fit Cloudflare's request limit.
- The service has no generated `*.up.railway.app` domain. Railway's edge still
  serves `spool.example.com` to anyone who connects to it directly, bypassing
  Cloudflare, which is why the server verifies Access assertions itself.

## Cloudflare Access

The Zero Trust team is `example.cloudflareaccess.com`, with GitHub as the login
method (an OAuth app whose callback is
`https://example.cloudflareaccess.com/cdn-cgi/access/callback`).

| Application | Destination | Policy |
| --- | --- | --- |
| Spool | `spool.example.com` | Allow the owner's email; GitHub only; 30-day session |
| Spool machine API | `spool.example.com/v1` | Bypass for everyone; Spool tokens protect it |

On the Railway service, `ACCESS_ISSUER` is `https://example.cloudflareaccess.com`
and `ACCESS_AUD` is the Spool application's AUD tag (Access → Applications →
Spool → Overview), not the machine API application's.

## Public artifact links

Sharing is off until `PUBLIC_SHARE_ORIGIN` is set. To enable it, add a separate
Railway custom domain such as `share.spool.example.com` to the same service.
Add its proxied CNAME and Railway verification TXT record in Cloudflare, and
leave that hostname outside the reader's Access application. Keep the reader
hostname and its Access policies as before. Verify that Cloudflare presents a
valid certificate for the share hostname: Universal SSL ordinarily covers only
first-level subdomains of the zone. A name such as `share-spool.example.com`
works with that coverage.

Set `PUBLIC_SHARE_ORIGIN=https://share.spool.example.com` on the Railway
service. Spool uses that origin to construct the copied URLs and serves only
shares and their embedded images on its hostname. Set
`PUBLIC_SHARE_READER_ORIGIN=https://spool.example.com` so absolute image URLs
from the private reader work in shared reports. Root-relative Spool image URLs
work without this variable if the report doesn't set a base URL. Keep the
original `Host` header intact through the proxies and bypass Cloudflare caching
for the share hostname so revocation takes effect on the next request.

After enabling, create a link for a synthetic artifact. In a signed-out browser
verify that the report and its embedded images load, `/api/sessions` and
`/artifacts/<id>/content` on the share hostname return 404, and the report and
image links return 404 after revocation. The share hostname is distinct so
scriptable artifact content never runs on the reader's origin.

## Antigravity rollout and recovery (migration 9)

Deploy the server before enabling collection on any machine. Keep a recovery
build of the previous release with `server/migrations/0009_antigravity.sql`
and the OpenCode-only status check in `server/src/delivery.rs` from this
release. You can deploy those two changes first and retain that Railway
deployment for rollback. Check `/healthz` and an existing OpenCode session
before proceeding.

Once migration 9 runs, the original binary fails SQLx's migration check at
startup. To roll back ingestion, deploy the recovery build against the same
database. Leave the migration history and archive intact. Check that OpenCode
still captures updates and that existing Antigravity sessions open without a
message composer. The recovery build rejects new `antigravity.v1` uploads.
After restoring the updated server, run `/spool-repair` on each opted-in
machine to catch up.

## Verify after deploying

- In a browser, `https://spool.example.com` asks for GitHub login, then shows the
  archive.
- `curl https://spool.example.com/v1/sync/sessions` returns 401 `unauthorized`
  (the bypass reaches Spool, which requires a token).
- Connecting to Railway directly returns 403 `forbidden`, because the origin
  rejects requests without an Access assertion:

  ```sh
  IP=$(dig +short <the custom domain's CNAME target> | tail -1)
  curl --resolve spool.example.com:443:$IP https://spool.example.com/api/sessions
  ```
- An agent's `spool_find_sessions` call succeeds from a configured machine.

## Archive read monitoring

`/healthz` checks the write pool for deployment readiness. The service separately
checks `SELECT 1` through the ordinary read pool every minute, with a two-second
deadline. In Railway logs, `archive_read_probe_ready` confirms a successful
startup probe. `archive_read_unavailable` marks three or more consecutive
failures, and `archive_read_recovered` marks the first success after a failure.
The probe checks the pool, not Cloudflare Access or individual reader queries;
verify the session and artifact lists in a signed-in browser after deploying.

To diagnose failed reads, filter Railway deploy logs by `@event:archive_read`
and look for `@status:>=500`. Search has separate events:
`archive_search_acquire` (`outcome=busy` is a connection acquisition timeout),
`archive_search_query` (elapsed time and SQLSTATE), and `archive_search`
(`deadline_expired=true` is the full HTTP timeout). Use these separately from
the read-pool signal. They report route templates and operation names without
search terms or archive content.
