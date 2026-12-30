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

Migration 25 refuses an archive with live or expired legacy artifacts by default.
On an isolated schema-24 restore, rehearse `spool-archive migrate --offline-artifact-pages`
with all writers stopped. This explicit opt-in still refuses live legacy image
references and unresolved reference backfill when live images exist. Before
scheduling a cutover, agree on the image conversion and link compatibility
plan and confirm the exact server image and matching client revision. Run the
migrator as the owner of the legacy artifact tables. The conversion stops if
existing or default table grants give access to other database roles; review
the required grants for the new schema before proceeding. Permanent share
URLs keep their tokens. Short-lived preview links expire at cutover; reload
the page in the signed-in reader to obtain a new preview.

Expired artifacts keep their IDs, titles, source and session, and timestamps.
The verified pre-upgrade backup is the only retained record of their former
media types, revisions, and byte sizes. Conversion creates no pages for them.

A fresh archive needs no conversion. For a fresh installation, run the
release image against a new database, then
[install and enroll the clients](client-setup.md#install-or-upgrade).
Use the applicable validation checks below before opening the archive.

#### Rehearse before scheduling the upgrade

- Identify the Railway project, environment, archive service, and database
  that its deployed `DATABASE_URL` actually resolves to. Match the database
  service or endpoint and the database name. Service names and database names
  alone are not unique. Record the current image, deployed configuration,
  writer epoch, and recovery target privately.
- Take a [logical backup](https://docs.railway.com/guides/postgres-backups-restores)
  and restore it to a separate, empty PostgreSQL instance. Keep it private,
  with no production routes or clients. Run the old image on a copy to verify
  recovery. Once conversion is ready, rehearse it with the release image on
  another copy. Agree on what conversion and startup changes a restore may
  discard. Allow time for the final backup, restore, and checks.
- Rehearse a traffic hold for the reader, API, and artifact hosts, including
  direct access to the Railway origin. It must block normal clients, including
  those with valid tokens or share URLs, while allowing operator checks and
  later admission of one upgraded machine at a time.

#### Drain and stop the old writer

1. Freeze changes to `main` and disable Railway's
   [GitHub autodeploy](https://docs.railway.com/deployments/github-autodeploys)
   before pushing the upgrade to `main`. Cancel pending archive deployments.
2. Pause normal use of Spool from the reader, CLI, OpenCode, and Antigravity.
   Stop issuing starts, messages, and artifact writes. On both machines, let
   active turns and managed background work finish. Wait for
   [delivery outcomes](messages.md#online-status-and-outcomes) to settle and
   verify the final session updates reached the old archive.
3. On each machine, as the user who installed Spool, run
   `launchctl bootout "gui/$(id -u)/app.spool.daemon"`. Use
   `launchctl print "gui/$(id -u)/app.spool.daemon"` to confirm the job is no
   longer registered. This stops both capture and delivery. Keep both machines
   logged in and leave their Spool settings, tokens, and local state in place.
4. Apply and verify the traffic hold. In Railway, use
   [Remove](https://docs.railway.com/deployments/reference#remove) on the
   **archive deployment**, leaving PostgreSQL running. Verify there is no
   pending deployment, active or draining archive replica, or other writer.
   An unavailable `/healthz` alone does not establish that the writer stopped.
5. Take the final backup of the verified database. Keep it on separate
   storage and restore it into an isolated database. Verify a pinned export
   and the legacy records selected for the rehearsal. Run the rehearsed
   conversion on a copy of that restore and check the result below.

#### Verify the candidate and admit traffic

Run these checks on the isolated candidate before starting the production
image. Replay URLs recorded before the upgrade, keeping their paths and
parameters and pointing them at the corresponding isolated hosts. Use
disposable content for write checks.

- Check the image revision, migration results, `/healthz`, and the pinned
  session export. Before opening pages or making other test writes, verify
  the first retention sweep against the agreed retention outcome, including
  artifacts protected by legacy grace periods or inbound image references.
- In a signed-in reader, follow the original session citations and artifact
  reader and download URLs. Check the intended content, favorites, and
  expired links.
- In a signed-out browser, verify a private reader link requires sign-in and
  the origin rejects unsigned reader requests. If sharing is enabled, follow
  the original share and shared-image URLs. Check they reach only the intended
  document and its bound images. Compare rendered images, download bytes,
  and media types against the old archive. Revoke a converted test share and
  check that its old page and image URLs stop working.
- In a disposable macOS profile with test credentials, install the exact
  client revision intended for both machines. Check capture, delivery,
  and artifact publish, find, and read with the clients you use.

Proceed only if the final restore passes conversion and validation. With the
old writer stopped and the traffic hold in place, verify the resolved
production database endpoint and name, the exact release revision, and
`SPOOL_REVISION_EPOCH`. Then follow the rehearsed conversion and deployment
procedure. The image migrates at startup, before `/healthz` is ready. Verify
startup and access boundaries before admitting any clients.

When ready for new writes, upgrade and check one machine at a time. The
[Spool installer](client-setup.md#install-or-upgrade) starts the daemon
immediately and pins the OpenCode plugin to the same published commit. Reuse
existing source aliases and tokens. If you use Yard's Antigravity MCP adapter,
set Yard's Spool checkout to the same revision and run `yard apply`. Reload
OpenCode sessions and start new Antigravity client sessions to load the new
tools. Resume normal use and re-enable autodeploy after both machines pass.

#### Recover a failed cutover

- Restore the pre-upgrade backup only if the traffic hold was effective and
  the changes since backup are limited to the agreed conversion and startup
  changes. Startup can run retention and projection before any client
  connects. Opening reader pages can record visits. If new capture, delivery,
  or user writes were accepted, or an untracked write path was open, preserve
  the upgraded database and fix forward.
- Use the previous image on the existing database only if it still supports
  the live schema and epoch. Otherwise use
  [the restore procedure](#restore-a-database-backup). Start the previous image
  with the verified recovery database and epoch. Railway's image rollback
  restores old variables and starts immediately; it cannot set the restored
  database target and new epoch for you or undo database writes.
- Before reopening, reinstall matching daemon, plugin, and Yard bundle if
  they changed. If the LaunchAgent is unchanged, bring it back with
  `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/app.spool.daemon.plist"`.
  Verify capture and delivery with the recovered archive.

Keep the current writer epoch for a routine in-place upgrade. If recovery
restores a backup, reserve an epoch higher than every epoch used by the
production archive, including one used during the failed cutover.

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
