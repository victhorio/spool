# Deployment

Production is one Railway archive service with Railway PostgreSQL, served at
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

## Deploy and recover the archive

Keep the current `SPOOL_REVISION_EPOCH` for routine deployments and set
`RAILWAY_DEPLOYMENT_DRAINING_SECONDS=40` so ingress can finish in-flight
requests. Any previous image used for recovery must support the live schema
and writer epoch.

Store migrations in `server-blood/migrations/`. Add new migrations without
editing existing files: the service verifies applied checksums in
`_sqlx_migrations`. Rehearse incompatible schema changes on a separate
database. Use the packaged image on the deployment architecture to verify
capture, delivery, and a pinned export.

### Roll out compact session references

Deploy the server first. It activates the configured epoch and assigns
references to existing sessions before serving traffic. Check an old link,
then open the same session through its new link. Pause cross-machine messages
while updating the daemon and plugin together on each machine. Reload active
OpenCode sessions before resuming delivery. An older plugin can still retrieve
native references, but cannot reply to a compact address from a new daemon.

Keep migration 18 and the registry when rolling back code. An older image
missing that migration will refuse to start. Use an older binary only at the
already active epoch. It cannot resolve compact links and may repair lineage
before activating a new epoch. Use the new migrator for recovery.

### Roll out the Antigravity integration

1. Pause starts and messages for both runtimes. Let managed turns finish
   and wait for pending deliveries to settle. Drain the previous server
   before applying migration 23: it removes columns used by the previous
   server for all delivery polls.
2. Push the server and reader. Confirm the deployed commit SHA in Railway,
   check `/healthz`, and verify the old replica shows `EXITED` or `REMOVED`.
   Resume OpenCode delivery once these checks pass.
3. Upgrade the daemon and plugin together on one machine. Verify ordinary
   OpenCode delivery, then start one managed Antigravity session and verify a
   mid-turn follow-up and reply. Upgrade the remaining clients before resuming normal
   Antigravity traffic.

After the new server accepts Antigravity queue traffic, fix forward. Keep the
applied migrations and queued deliveries.

### Enable Antigravity resume

Deploy migration 24 and the server before updating daemons. Older daemons
continue to advertise only attached sessions. Migration 24 enables resume
for managed sessions with accepted starts. If the start receipt has already
expired, it requires an archived Antigravity session on the same source.
Let active turns finish before restarting each daemon. With `agy` 1.6.5,
send a follow-up to a session from the previous boot and verify its reply
comes from the same address.

### Artifact pages compatibility

Spool supports PostgreSQL 17 as its baseline. Artifact discovery requires a
UTF-8 database with PostgreSQL's built-in
[`pg_c_utf8` collation](https://www.postgresql.org/docs/17/collation.html).

New databases and archives without legacy artifacts can migrate at startup.
For a fresh installation,
[install and enroll the clients](client-setup.md#install-or-upgrade).
Migration 25 refuses live or expired legacy artifacts on ordinary startup. The
[artifact cutover procedure](../dev/artifact-cutover.md) generates and
reproves the manifest only on a private schema-24 restore over a local
Unix socket. For the in-place upgrade, stage the sealed manifest over
the verified database connection after stopping all writers.

#### Prepare and rehearse

- Identify the Railway project, environment, archive deployment, and the
  PostgreSQL endpoint and database name resolved by its live `DATABASE_URL`.
  Do not infer the target from service names. Record the image, configuration,
  and `SPOOL_REVISION_EPOCH` privately. Pin the candidate image and matching
  client revision.
- Pass the [synthetic migration checks](../dev/artifact-migration-validate.ts).
  Rehearse the `psql` staging path on synthetic data. Take a full
  [logical backup](https://docs.railway.com/guides/postgres-backups-restores)
  and rehearse its restore into a separate, empty PostgreSQL instance. Verify
  recovery with the old image and conversion with the candidate on separate
  copies. Use the aggregate-only inventory on the private schema-24 clone.
  Keep the backup, original payloads, manifest, and any sampled URLs private.
- Rehearse blocking normal reader, API, preview, and share traffic, including
  direct access to the Railway origin and requests with valid credentials or
  tokens. Keep an operator-only route for checks and allow clients back one
  machine at a time.

#### Drain and take the final backup

1. Freeze `main`, disable Railway
   [autodeploy](https://docs.railway.com/deployments/github-autodeploys),
   and cancel pending archive deployments. Pause reader, CLI, OpenCode, and
   Antigravity use. On both machines let active turns and managed background
   work finish. Wait for [delivery outcomes](messages.md#online-status-and-outcomes)
   to settle and confirm the final captures reached the archive.
2. On each machine, run `launchctl bootout "gui/$(id -u)/app.spool.daemon"`
   as the installing user. Confirm the job is absent with
   `launchctl print "gui/$(id -u)/app.spool.daemon"`. This stops capture and
   delivery; keep both machines logged in and retain their tokens and state.
3. Apply and verify the traffic hold. In Railway, use
   [Remove](https://docs.railway.com/deployments/reference#remove) on the
   archive deployment and leave PostgreSQL running. Confirm there is no
   pending deployment, active or draining replica, or other database writer.
   An unavailable `/healthz` does not prove the writer stopped.
4. Take a final full backup of the verified, stopped-writer database. Keep
   it on separate storage and verify the restore in isolation, including a
   pinned session export. On a private clone from that fixed backup, prepare
   the final manifest and the exact originals of any documents it rewrites.
   Approve the manifest digest before staging it on the clone. Keep the
   source stopped through conversion and verification.

#### Verify the conversion on the private clone

Approve the SHA-256 of the exact UTF-8 manifest body with no trailing
newline. Before staging, the importer uses read-only queries to regenerate
the manifest and originals and checks both against the approved files.
Run the [native archive build](development.md#blood-server) from the pinned
prerelease checkout. From its repository root, migrate as the archive table
owner. For rehearsal, set `CUTOVER_DATABASE_URL` to the private clone. Use
the existing archive writer epoch and the same approved digest:

```sh
DATABASE_URL="$CUTOVER_DATABASE_URL" \
  SPOOL_REVISION_EPOCH="$ARCHIVE_EPOCH" \
  SPOOL_ARTIFACT_CUTOVER_SHA256="$APPROVED_DIGEST" \
  SPOOL_MIGRATIONS_DIR="$PWD/server-blood/migrations" \
  ./.local/spool-archive migrate --offline-artifact-pages
```

The migrator checks schema, grants, and locked source rows and refuses
unresolved reference backfill or unhandled live image references. Do not
replace the approved files with output from the deployment database. If
the input differs, stop and repeat backup, clone review, and approval.

Before starting the candidate, check retention eligibility on the
converted clone. Verify its first sweep before opening pages. Conversion
keeps visits, favorites, and grace. It holds original images based on
referring artifacts' retention at cutover, including transitive references.
Shares, favorites, and cycles can give indefinite holds. Later edits do not
shorten a hold.

Complete these checks on the converted clone before approving cutover.
Replay the original link paths and query strings on the isolated hosts.

- Compare the pinned session export with the pre-conversion export and
  follow its original citation.
- Migration keeps artifact IDs, dates, and provenance. A live artifact gets
  a first page with its original type, revision, and permanent share token.
  Publication time is the original creation time. The signed-in
  `/artifacts/{id}/content` route addresses that fixed page; rewritten
  documents can differ in bytes and size. Expired entries have no pages.
  Their former media type, revision, and size stay in the backup.
- The converted document binds its own image copies. The original image
  remains a standalone artifact; changes to it do not update the copies.
  Compare rendered images, download bytes, and media types. Bound PNG and
  WebP that pass the format check render inline in previews and shares.
  `download=1` requests a download. Old preview grants and derived
  share-image URLs stop working; reload the page for fresh image URLs.
- Signed out, verify that private links require sign-in and the origin
  rejects unsigned reader requests. Follow a permanent share URL and check
  that it serves only its page and bound attachments. On disposable test
  content, revoke the share and verify that the page and its new attachment
  URLs stop working.

#### Stage and migrate the stopped-writer database

Keep all writers stopped and keep the traffic hold in place. Verify the
database endpoint and name, schema 24, archive table owner, pinned
prerelease revision, and unchanged writer epoch before making any writes.

1. Follow [Stage the approved manifest](../dev/artifact-cutover.md#stage-the-approved-manifest):
   use `emit-stage` offline with the approved digest, then feed the sealed
   `stage.sql` to `psql` on standard input as the archive table owner, using
   the verified connection. Staging runs in one transaction and keeps the
   database audit settings. Keep the originals private; do not run the
   converter or clone importer against the deployment database.
2. Run the checked `migrate --offline-artifact-pages` command above with
   the same archive table owner and database used for `psql`. Set
   `CUTOVER_DATABASE_URL` for that connection. Use the same digest, revision,
   and epoch as on the clone. Verify migrations 25 and 26 are applied and the
   stage has been removed before starting the release image.

#### Deploy and admit traffic

Deploy only after migration and verification pass. Confirm the deployed
revision, `/healthz`, and the access boundaries before admitting clients.

Upgrade one machine at a time when ready for new writes. The
[Spool installer](client-setup.md#install-or-upgrade) pins the matching
OpenCode plugin and starts the daemon immediately. Reuse the source aliases
and tokens. If using Yard's Antigravity MCP adapter, run `yard apply` with
Yard's Spool checkout at the same revision. Reload OpenCode and start new
Antigravity sessions. Check capture, delivery, and artifact publish, find,
and read before restoring normal use and re-enabling autodeploy.

#### Recover a failed cutover

- Keep writers and traffic stopped. A staging rollback leaves no new
  stage; a migration rollback leaves the committed stage intact. After an
  error or a lost connection, check migration history and stage state.
  At schema 24 with no stage, retry staging after resolving the failure.
  With the matching stage, retry migration with the same digest. If
  migrations 25 and 26 applied and the stage is gone, continue verification.
  If the source snapshot changed, abandon the matching stage using the
  cleanup below before taking a new backup and repeating private rehearsal
  and approval. Keep the approved files and backup.
- Before new writes, restart the previous image only if it still supports
  the live schema and epoch. Otherwise
  [restore the verified backup](#restore-a-database-backup) with a new epoch.
  Check the database and epoch before startup. Railway image rollback
  restores old variables and does not roll back the database.
- Restore only if all changes since backup are accounted for and can be
  discarded. Retention and projection can write during startup; signed-in
  page visits can write too. If new capture, delivery, or user writes were
  accepted, or a write path was untracked, preserve the database and fix forward.
- Reinstall the matching daemon, plugin, and Yard bundle if they changed.
  If the previous LaunchAgent is unchanged, bring it back with
  `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/app.spool.daemon.plist"`.
  Verify capture and delivery with the recovered archive.

For an approved abandonment of a matching stage at schema 24, connect as
the archive table owner and run both drops in one transaction. Check its
digest privately with
`SELECT encode(sha256(convert_to(body,'UTF8')),'hex') FROM spool_artifact_cutover.manifest`
first. Require exactly one row and the approved digest. Do not use `CASCADE`.

```sql
BEGIN;
DROP TABLE spool_artifact_cutover.manifest;
DROP SCHEMA spool_artifact_cutover;
COMMIT;
```

### Switch database writers

For a handoff without a breaking schema or client change, give in-flight
deliveries time to receive an OpenCode acknowledgement. Leave the daemons
running so they retry capture. Verify the final backup and keep a copy on
separate storage: a dump on the database volume shares its failure risk.

### Restore a database backup

1. Stop the old writer and confirm it has stopped before starting the restore.
   Epoch checks cannot stop writes to a different database or drain in-flight
   writes and deliveries.
2. Reserve a new `SPOOL_REVISION_EPOCH` in the deployment's recovery record,
   outside PostgreSQL. Use a number higher than every epoch previously used
   by that archive.
3. Restore the database, including `session_refs` and `session_ref_number`.
   Set the new epoch for `serve`, `migrate`, and operator commands that write
   to the archive. Keep it set in subsequent deployments.
4. Run `migrate` before using `serve` directly. The packaged service migrates
   at startup. The database rejects new snapshot writes at an older epoch.

Existing revisions and references keep their numbers. New revisions use a
new range, and new references start with the new epoch. A reference lost
with writes after the backup stops resolving, even if the session is captured
again. Never reset the sequence or delete registry rows.

Verify an export and follow a pinned link from the backup before resuming
capture. Check that a citation issued after the backup fails rather than
retargeting. PostgreSQL holds all accepted evidence, including packed details.

## Timeline projector

The Docker image includes the projector. When running the archive binary
outside the image, set `SPOOL_TIMELINE_WORKER` to the compiled
`scripts/timeline-worker.ts` executable. An empty value pauses projection;
already-indexed citations, capture, and verified exports stay available.
Pending work resumes when the projector restarts.

To requeue a session's timeline without changing its evidence or revision:

```sh
spool-server session rebuild-timeline "$SOURCE_UUID" "$SESSION_ID"
```

## Compressed details

`SPOOL_COMPRESS_DETAILS=1` stores newly submitted projected messages with up
to 512 KiB of combined JSON and rendering in a packed frame. Both storage
[layouts](ingestion.md#stored-details) remain readable. Changing the setting
does not rewrite historical rows or require a client update.

### Recovery

To stop compressed writes, set `SPOOL_COMPRESS_DETAILS=0` and restart the
service. Existing packed rows remain readable. Unpacking does not undo
migrations.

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

## Artifact hosts

Set `ARTIFACT_PREVIEW_ORIGIN` to an HTTPS hostname on a different site from the
reader. Set `ARTIFACT_READER_ORIGIN` to the reader's exact origin. Point the
preview hostname at the archive service without an Access application or
edge caching on that hostname. The signed-in reader issues short-lived grants
for HTML and SVG; the preview host accepts only those grants. Without a
preview origin, raw HTML and SVG are served as inert text on the reader.

Use `PUBLIC_SHARE_ORIGIN` for a separate public hostname, preferably on the
same site as the preview and a different site from the reader. Preview grants
and public share URLs are independent. Verify that both hostnames reject
reader and machine API paths.

## Public artifact links

Sharing is off until `PUBLIC_SHARE_ORIGIN` is set. To enable it, add a separate
Railway custom domain such as `share.example.net` to the same service.
Add its proxied CNAME and Railway verification TXT record in Cloudflare, and
leave that hostname outside the reader's Access application. Keep the reader
hostname and its Access policies as before. Verify that Cloudflare presents a
valid certificate for the share hostname: Universal SSL ordinarily covers only
first-level subdomains of the zone. A name such as `share-spool.example.com`
works with that coverage.

Set `PUBLIC_SHARE_ORIGIN=https://share.example.net` on the Railway service.
Spool uses that origin for public page links and their bound attachments.
Set `PUBLIC_SHARE_READER_ORIGIN=https://spool.example.com` to preserve
reader-relative artifact and session links in shared HTML and Markdown,
including `/artifacts?view=favorites`. Those links still require sign-in.
Keep the original `Host` header intact through the proxies and bypass
Cloudflare caching for the share hostname so revocation takes effect on the
next request.

When retiring a public hostname without redirects, rotate its share tokens
to preserve shared status while invalidating the old URLs. Removing DNS alone
does not invalidate the old tokens on the new hostname.

The origin applies separate request budgets to public shares, preview reads,
and device enrollment. Public shares, private previews, and reader downloads
each have their own worker and large response capacity. Configure Cloudflare
rate limits in addition to these origin limits.

After enabling, share a page of a synthetic artifact. In a signed-out browser
verify that the page and its bound attachments load, and that the share hostname
returns 404 for `/api/sessions` and private page URLs. Revoke the share and verify
that its page and attachment URLs return 404. The share hostname is distinct
so scriptable artifact content never runs on the reader's origin.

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
