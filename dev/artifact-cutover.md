# Prepare the offline artifact image manifest

Run this tool on an **isolated, restored schema-24 database** after stopping writers. It requires UTF-8 PostgreSQL with `listen_addresses=''`, a local Unix socket, and peer or local trust authentication. It does not read connection URLs, use TCP, load a `.psqlrc`, run document code, or fetch document URLs. Do not export restored contents to a terminal or a shared directory.

Use Bun 1.5.0 and the checkout's frozen dependencies. The checkout must already have commit `5dd8e15b2d083a5eb75786313a328a74e730eae2` locally. The tool reads `scripts/share-rewrite.ts` from that revision and verifies its exact SHA-256 before loading the old HTML rewriter with synthetic URL labels. A missing or different source blocks the run; there is no runtime legacy renderer. Export the exact configured legacy preview-reader and public-share-reader origins in `SPOOL_CUTOVER_READER_ORIGIN` and `SPOOL_CUTOVER_SHARE_READER_ORIGIN`. Explicitly set an origin to the empty string if it was absent. The approved manifest seals both values.

```sh
# Run from the Spool repository root. Use shell variables from the offline setup.
bun --no-env-file scripts/artifact-cutover.ts dry-run \
  --socket "$OFFLINE_SOCKET" --port "$OFFLINE_PORT" --database "$OFFLINE_DB"

bun --no-env-file scripts/artifact-cutover.ts prepare \
  --socket "$OFFLINE_SOCKET" --port "$OFFLINE_PORT" --database "$OFFLINE_DB" \
  --output "$PRIVATE_PLAN_DIRECTORY"
```

Use `--user ROLE` if the local database role differs from the current account. `--output` must be a new absolute directory in an owner-only parent outside the checkout. Only counts and fixed diagnostic codes go to standard output. Reconcile the counts with [`artifact-upgrade-inventory.sql`](artifact-upgrade-inventory.sql). For an unexpected code or count, stop. Do not change the staged rows manually. `changed_html_with_style_or_script` flags active content for review: the tool checks exact URL spans and keeps the other source bytes, but does not execute or validate arbitrary scripts or styles.

`residual_mentions` counts source ranges that still mention an image also converted in the same HTML page. Text, comments, descriptive attributes, and ordinary reader links stay byte-for-byte. Mentions in scripts, styles, resource attributes, and unknown contexts remain a blocker. The diagnostic contains counts by context only.

For the separately reviewed private script, read the approved SHA-256 of the exact original UTF-8 HTML from your private review record and export it as `SPOOL_CUTOVER_REVIEWED_HTML_SHA256` for dry-run, prepare, and local import. Do not print it or put it in command arguments. Confirm the absolute signed-in reader raw URLs and both the image and navigation uses during operator review. The converter requires a single unshared HTML document with that digest and one script URL to a target independently proved as a static embed. The same script object may contain one other raw URL to a live unshared PNG or WebP from the same source that the old index marks as nonembedded and that has no static rewrite. The second URL creates no attachment.

The converter checks syntax without executing the script. It preserves the entire script byte-for-byte, including both authenticated raw URLs and their existing routing and cross-origin rules. A relative URL, another origin, or additional unknown usage still blocks. Review `residual_mentions.reviewed_script_raw_url: 1` before approval. The manifest seal covers the review input and the original document digest; `emit-stage` needs only the approved manifest digest.

`prepare` creates an owner-only directory containing:

- `manifest.json`: The exact UTF-8 body, with no trailing newline. It seals the full legacy reference index and snapshot fields for every live text and image row. Only changed text appears as a replacement. Only images with embedded references need payload digests; explicit bindings copy the original PNG or WebP bytes into the referring artifact.
- `originals.json`: Exact pre-conversion text and fingerprints for changed documents. Keep this private together with the verified full legacy backup, which also retains unchanged source and original image bytes.
- `manifest.sha256`: Lowercase SHA-256 of `manifest.json` without a trailing newline in the hashed input.

### Stage the approved manifest

Review the aggregate reconciliation and approve the manifest digest independently. For the offline rehearsal, import the exact approved file set into the socket-only schema-24 database. Import recomputes the plan, checks the exact manifest and originals, checks the approved digest, then inserts the verified body into the private manifest table. A changed snapshot, existing stage, or failed check blocks import. Use the same exact digest for migration 25; it rechecks the stage and legacy snapshot under the migration lock.

```sh
SPOOL_ARTIFACT_CUTOVER_SHA256="$APPROVED_DIGEST" \
  bun --no-env-file scripts/artifact-cutover.ts import \
  --socket "$OFFLINE_SOCKET" --port "$OFFLINE_PORT" --database "$OFFLINE_DB" \
  --input "$PRIVATE_PLAN_DIRECTORY"
```

To stage on the stopped-writer target, generate a private psql input file from the **same** reviewed files and approved digest. `emit-stage` has no database arguments or connection. Do not rerun the conversion against the target.

```sh
SPOOL_ARTIFACT_CUTOVER_SHA256="$APPROVED_DIGEST" \
  bun --no-env-file scripts/artifact-cutover.ts emit-stage \
  --input "$PRIVATE_PLAN_DIRECTORY" --output "$PRIVATE_STAGE_DIRECTORY"

# Use the approved connection to the stopped-writer target.
psql -X -w -q --set=ON_ERROR_STOP=1 --file=- \
  < "$PRIVATE_STAGE_DIRECTORY/stage.sql"
```

Keep `stage.sql` private. It contains the sealed manifest. The script loads it with `COPY FROM STDIN` and checks its digest before committing. It does not change PostgreSQL audit settings. A failed load rolls back its staging objects; a successful load refuses to overwrite an existing stage. If the migration rolls back, reuse the stage under the same approval only after correcting the cause and verifying the snapshot still matches. To abandon a staged run before migration, use the [cutover runbook](../docs/deployment.md#artifact-pages-compatibility).

Run the isolated migration and independent before/after checks in the runbook before approving any cutover. Keep the full backup and private originals until recovery has been verified. The synthetic converter check is `bun --no-env-file dev/artifact-cutover-validate.ts`.

Relevant references: [psql connection and script controls](https://www.postgresql.org/docs/18/app-psql.html), [PostgreSQL COPY](https://www.postgresql.org/docs/18/sql-copy.html), [HTML image candidate parsing](https://html.spec.whatwg.org/multipage/images.html#parse-a-srcset-attribute), and [Markdown link reference definitions](https://spec.commonmark.org/0.31.2/#link-reference-definitions).
