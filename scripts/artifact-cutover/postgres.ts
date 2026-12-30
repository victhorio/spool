import { isAbsolute } from "node:path"
import type { DocumentRow, Edge, ImageRow, Snapshot } from "./plan"

export type Connection = { socket: string; port: string; database: string; user?: string }

const schema24 = (offline: boolean) => `
DO $$
BEGIN
    IF current_setting('server_encoding') <> 'UTF8'
        ${offline ? "OR current_setting('listen_addresses') <> '' OR inet_server_addr() IS NOT NULL" : ""}
        OR (SELECT array_agg(version ORDER BY version) FROM public._sqlx_migrations WHERE success)
           IS DISTINCT FROM ARRAY(SELECT generate_series(1,24)::bigint)
        OR EXISTS (SELECT FROM public._sqlx_migrations WHERE NOT success)
    THEN
        RAISE EXCEPTION 'cutover requires an eligible schema 24 database';
    END IF;
END;
$$;
`

const snapshotSql = `
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL row_security = off;
${schema24(true)}
SELECT json_build_object('kind','pending','value',count(*)::integer)::text
FROM public.artifact_reference_backfill;

SELECT json_build_object('kind','references','value',
    encode(sha256(convert_to(coalesce(string_agg(json_build_array(document_id,image_id,embedded)::text,E'\\n'
        ORDER BY document_id COLLATE "C",image_id COLLATE "C"),''),'UTF8')),'hex'))::text
FROM public.artifact_image_references;

SELECT json_build_object('kind','document','value',row_to_json(d))::text
FROM (
    SELECT id AS document_id, source_id, revision::text AS old_revision, media_type AS old_media_type,
        share_token AS old_share_token, encode(sha256(convert_to(text_content,'UTF8')),'hex') AS old_sha256,
        text_content AS text
    FROM public.artifacts WHERE text_content IS NOT NULL
) d ORDER BY d.document_id COLLATE "C";

SELECT json_build_object('kind','image','value',row_to_json(i))::text
FROM (
    SELECT id AS image_id, source_id, revision::text AS old_revision, media_type AS old_media_type,
        share_token AS old_share_token, CASE WHEN EXISTS (
            SELECT FROM public.artifact_image_references r WHERE r.image_id=a.id AND r.embedded
        ) THEN encode(sha256(binary_content),'hex') END AS old_sha256, size
    FROM public.artifacts a WHERE media_type LIKE 'image/%'
) i ORDER BY i.image_id COLLATE "C";

SELECT json_build_object('kind','edge','value',row_to_json(r))::text
FROM public.artifact_image_references r
JOIN public.artifacts a ON a.id=r.image_id AND a.media_type LIKE 'image/%'
ORDER BY r.document_id COLLATE "C", r.image_id COLLATE "C";

SELECT json_build_object('kind','live','value',id)::text FROM public.artifacts ORDER BY id COLLATE "C";
COMMIT;
`

export function validConnection(connection: Connection) {
  // libpq splits a comma-delimited host string and a connection string in a
  // database argument overrides the explicitly supplied socket.
  return isAbsolute(connection.socket) && !/[,\p{Cc}]/u.test(connection.socket) &&
    /^[1-9][0-9]{0,4}$/.test(connection.port) && Number(connection.port) <= 65535 &&
    /^[A-Za-z_][A-Za-z0-9_-]*$/.test(connection.database) &&
    (connection.user === undefined || /^[A-Za-z_][A-Za-z0-9_-]*$/.test(connection.user))
}

async function psql(connection: Connection, sql: string, failure: string) {
  const args = [
    "psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1",
    "-h", connection.socket, "-p", connection.port, "-d", connection.database,
  ]
  if (connection.user) args.push("-U", connection.user)
  args.push("-f", "-")
  const process = Bun.spawn(args, {
    stdin: new Blob([sql]),
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: Bun.env.PATH, LC_ALL: "C", PGAPPNAME: "spool-artifact-cutover",
      PGCLIENTENCODING: "UTF8", PGCONNECT_TIMEOUT: "5", PGPASSFILE: "/dev/null",
      PGOPTIONS: "-c search_path=pg_catalog,public -c lock_timeout=5s" },
  })
  const [output, status] = await Promise.all([new Response(process.stdout).text(), process.exited])
  if (status !== 0) throw new Error(failure)
  return output
}

type SnapshotLine = { kind: "document"; value: DocumentRow } | { kind: "image"; value: ImageRow } |
  { kind: "edge"; value: Edge } | { kind: "live"; value: string } | { kind: "pending"; value: number } |
  { kind: "references"; value: string }

export async function readSnapshot(connection: Connection): Promise<Snapshot> {
  const output = await psql(connection, snapshotSql, "snapshot_read_failed")
  const snapshot: Snapshot = { documents: [], images: [], edges: [], live_ids: [], pending: -1, references_sha256: "" }
  for (const line of output.trimEnd().split("\n")) {
    const row = JSON.parse(line) as SnapshotLine
    switch (row.kind) {
      case "document": snapshot.documents.push(row.value); break
      case "image": snapshot.images.push(row.value); break
      case "edge": snapshot.edges.push(row.value); break
      case "live": snapshot.live_ids.push(row.value); break
      case "pending": snapshot.pending = row.value; break
      case "references": snapshot.references_sha256 = row.value; break
    }
  }
  if (snapshot.pending < 0 || !/^[0-9a-f]{64}$/.test(snapshot.references_sha256)) throw new Error("snapshot_read_failed")
  return snapshot
}

export async function stageScript(body: string, approvedHash: string, offline: boolean) {
  if (!/^[0-9a-f]{64}$/.test(approvedHash) || /[\r\n]/.test(body)) throw new Error("invalid approval")
  const ddl = await Bun.file(new URL("../../dev/artifact-cutover-stage.sql", import.meta.url)).text()
  // The exact manifest is carried as a single CSV field rather than an SQL
  // literal. JSON.stringify never puts a physical CR or LF in this field.
  const csvField = `"${body.replaceAll('"', '""')}"`
  return `\\set ON_ERROR_STOP on
\\set VERBOSITY terse
\\set QUIET on
\\encoding UTF8
BEGIN;
SET LOCAL search_path = pg_catalog,public;
SET LOCAL lock_timeout = '5s';
${schema24(offline)}
${ddl}
COPY spool_artifact_cutover.manifest (body) FROM STDIN WITH (FORMAT csv);
${csvField}
\\.
DO $$
BEGIN
    IF (SELECT count(*) FROM spool_artifact_cutover.manifest) <> 1
        OR (SELECT encode(sha256(convert_to(body,'UTF8')),'hex') FROM spool_artifact_cutover.manifest)
           IS DISTINCT FROM '${approvedHash}'
    THEN
        RAISE EXCEPTION 'staged manifest does not match the approved byte digest';
    END IF;
END;
$$;
COMMIT;
`
}

export async function stage(connection: Connection, body: string, approvedHash: string) {
  return await psql(connection, await stageScript(body, approvedHash, true), "staging_failed")
}
