import assert from "node:assert/strict"
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { command } from "./command"
import { startNativePostgres } from "./native-postgres"

const [binary] = process.argv.slice(2)
const postgresBin = process.env.SPOOL_TEST_POSTGRES_BIN
if (!binary || !postgresBin || process.argv.length !== 3) {
  throw Error(
    "Usage: SPOOL_TEST_POSTGRES_BIN=POSTGRES_BIN bun dev/artifact-migration-validate.ts SPOOL_ARCHIVE",
  )
}

const archiveBinary = path.resolve(binary)
const bin = path.resolve(postgresBin)
const root = await mkdtemp(path.join(tmpdir(), "mig-"))
const env = { PATH: process.env.PATH, HOME: root }
const fixture = path.join(root, "pre-pages")
const migrations = path.resolve(import.meta.dir, "../server-blood/migrations")
const offline = ["migrate", "--offline-artifact-pages"]
let postgres: Awaited<ReturnType<typeof startNativePostgres>> | undefined
try {
  await mkdir(fixture)
  for (const name of await readdir(migrations)) {
    if (name.endsWith(".sql") && name < "0025")
      await copyFile(path.join(migrations, name), path.join(fixture, name))
  }
  postgres = await startNativePostgres(root, bin, env)
  await postgres.sql(
    "CREATE ROLE archive_owner LOGIN; CREATE ROLE archive_reader LOGIN",
  )
  await postgres.sql("CREATE DATABASE archive OWNER archive_owner")
  const database = new URL(postgres.url)
  database.pathname = "/archive"
  database.searchParams.set("user", "archive_owner")
  const reader = new URL(database)
  reader.searchParams.set("user", "archive_reader")
  const sql = (query: string) =>
    command(
      [
        path.join(bin, "psql"),
        "-d",
        database.href,
        "-XAtq",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        query,
      ],
      root,
      env,
    )
  async function run(args: string[], extra: Record<string, string> = {}) {
    const child = Bun.spawn([archiveBinary, ...args], {
      cwd: root,
      env: {
        ...env,
        DATABASE_URL: database.href,
        SPOOL_MIGRATIONS_DIR: migrations,
        SPOOL_REVISION_EPOCH: "3",
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(30_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, stdout, stderr }
  }

  const uninitialized = await run(offline)
  assert.equal(uninitialized.code, 1, uninitialized.stderr)
  assert.match(uninitialized.stderr, /requires applied schema 24/)
  assert.equal(await sql("SELECT to_regclass('_sqlx_migrations') IS NULL"), "t")
  const baseline = await run(["migrate"], { SPOOL_MIGRATIONS_DIR: fixture })
  assert.equal(baseline.code, 0, baseline.stderr)
  await sql(`
    SET spool.archive_writer='1';
    SET spool.revision_epoch='3';
    INSERT INTO sources (id,label,token_hash) VALUES (gen_random_uuid(),'legacy',sha256('synthetic source'));
    INSERT INTO sessions (source_id,session_id,revision,format,info,info_sha256,upstream_version,collector_version,captured_at,parent_id)
    SELECT id,'origin',next_archive_revision(0),'opencode.v2','{"parentID":"pending-lineage"}',
      sha256('{"parentID":"pending-lineage"}'),'fixture','fixture','2023-01-02T00:00:00Z','' FROM sources;
    INSERT INTO messages (source_id,session_id,message_id,position,payload,payload_hash)
    SELECT id,'origin','fixture',0,'{ "text": "雪" }',sha256('{ "text": "雪" }') FROM sources;
    INSERT INTO artifacts (id,source_id,session_id,title,media_type,revision,size,text_content,binary_content,share_token,created_at,updated_at)
    SELECT v.id,s.id,'origin',v.title,v.media,v.revision,
      coalesce(octet_length(v.text),octet_length(v.bytes)),v.text,v.bytes,v.token,
      '2022-01-02T03:04:05.123456Z','2022-11-12T08:09:10.987654Z'
    FROM sources s CROSS JOIN (VALUES
      ('art_23456789abcd','A graced title 雪','text/html',9,'<p>' || repeat('雪', 30000) || '</p>',NULL::bytea,NULL::uuid),
      ('art_abcdefghijkm','Shared image','image/png',6,NULL,decode('89504e47000aff','hex'),'7dba40c5-4892-47e1-bffc-0d2a5582d209'::uuid),
      ('art_abcdef222222','Favorite SVG','image/svg+xml',4,'<svg xmlns="http://www.w3.org/2000/svg"/>',NULL,NULL),
      ('art_abcdef333333','Sweep eligible','text/plain',1,'',NULL,NULL)
    ) v(id,title,media,revision,text,bytes,token);
    INSERT INTO artifact_owner (artifact_id,favorite,last_opened_at,grace_until) VALUES
      ('art_23456789abcd',false,'2023-01-02T03:04:05Z',now()+interval '5 days 1 microsecond'),
      ('art_abcdef222222',true,NULL,NULL);
    INSERT INTO artifact_previews VALUES (sha256('synthetic preview'), 'art_23456789abcd', 9, now()+interval '8 minutes');
    INSERT INTO expired_artifacts
    SELECT 'art_23456789abce','Already expired','text/markdown',8,284,id,'origin',
      '2022-01-02T03:04:05.123456Z','2022-11-12T08:09:10.987654Z','2023-06-01T00:00:00.123456Z'
    FROM sources;
  `)

  const rows = (select: string, key: string) =>
    sql(`
    SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY ${key}), '[]') FROM (${select}) r
  `)
  const readLegacy = () =>
    Promise.all([
      rows("SELECT * FROM artifacts", "id"),
      rows("SELECT * FROM expired_artifacts", "id"),
      rows("SELECT * FROM artifact_owner", "artifact_id"),
      rows("SELECT * FROM artifact_previews", "token_hash"),
    ])
  const history = () =>
    rows("SELECT * FROM _sqlx_migrations WHERE version<=24", "version")
  const archive = () =>
    Promise.all([
      rows("SELECT * FROM sessions", "session_id"),
      rows("SELECT * FROM messages", "message_id"),
      rows("SELECT * FROM session_refs", "ref"),
      sql("SELECT last_value FROM session_ref_number"),
    ])
  const [legacy, previousHistory, previousArchive] = await Promise.all([
    readLegacy(),
    history(),
    archive(),
  ])
  const expiredIdentityColumns =
    "id,title,source_id,session_id,created_at,updated_at,expired_at"
  const expectedMigrated = [
    legacy[0],
    await rows(`SELECT ${expiredIdentityColumns} FROM expired_artifacts`, "id"),
    legacy[2],
  ]

  async function rejected(
    args: string[],
    error: RegExp,
    extra?: Record<string, string>,
  ) {
    const result = await run(args, extra)
    assert.equal(result.code, 1, result.stderr)
    assert.match(result.stderr, error)
    assert.equal(
      await sql(`SELECT (SELECT epoch FROM archive_revision_state),
      (SELECT max(version) FROM _sqlx_migrations), to_regclass('artifact_pages') IS NULL,
      to_regclass('legacy_artifacts') IS NULL`),
      "3|24|t|t",
    )
  }
  await rejected(["migrate"], /"sqlstate":"P0001"/)
  await rejected(["migrate"], /"sqlstate":"P0001"/, {
    PGOPTIONS: "-c spool.offline_artifact_pages=true",
  })
  await rejected(["serve", "0", "--migrate"], /"sqlstate":"P0001"/, {
    PGOPTIONS: "-c spool.offline_artifact_pages=true",
  })
  await rejected(["migrate"], /"sqlstate":"25006"/, {
    PGOPTIONS: "-c default_transaction_read_only=on",
  })
  await rejected(
    offline,
    /requires applied schema 24 and migration files 25 and 26/,
    { SPOOL_MIGRATIONS_DIR: fixture },
  )
  const pages = "0025_artifact_pages.sql"
  await copyFile(path.join(migrations, pages), path.join(fixture, pages))
  await rejected(
    offline,
    /requires applied schema 24 and migration files 25 and 26/,
    { SPOOL_MIGRATIONS_DIR: fixture },
  )
  const discovery = "0026_artifact_discovery.sql"
  await copyFile(
    path.join(migrations, discovery),
    path.join(fixture, discovery),
  )
  await Bun.write(path.join(fixture, "0027_unrelated.sql"), "SELECT 1;\n")
  await rejected(offline, /cannot apply other migrations/, {
    SPOOL_MIGRATIONS_DIR: fixture,
  })
  await sql(`GRANT SELECT (title) ON artifacts TO archive_reader`)
  await rejected(offline, /"sqlstate":"P2502"/)
  assert.equal(
    await sql(
      "SELECT has_column_privilege('archive_reader','artifacts','title','SELECT')",
    ),
    "t",
  )
  await sql(
    `REVOKE SELECT (title) ON artifacts FROM archive_reader; GRANT SELECT ON artifacts TO archive_reader`,
  )
  await rejected(offline, /"sqlstate":"P2502"/)
  await sql(`REVOKE SELECT ON artifacts FROM archive_reader`)
  await sql(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO archive_reader`,
  )
  await rejected(offline, /"sqlstate":"P2502"/)
  await sql(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM archive_reader`,
  )

  await sql(
    `UPDATE artifacts SET id='art_123456789012' WHERE id='art_abcdef333333'`,
  )
  await rejected(offline, /"sqlstate":"23514"/)
  await sql(
    `UPDATE artifacts SET id='art_abcdef333333' WHERE id='art_123456789012';
     UPDATE expired_artifacts SET id='art_123456789012' WHERE id='art_23456789abce'`,
  )
  await rejected(offline, /"sqlstate":"23514"/)
  await sql(
    `UPDATE expired_artifacts SET id='art_23456789abce' WHERE id='art_123456789012';
     INSERT INTO artifact_image_references VALUES ('art_23456789abcd','art_abcdefghijkm',false)`,
  )
  await rejected(offline, /"sqlstate":"P2501"/)
  assert.equal(await sql("SELECT count(*) FROM artifact_image_references"), "1")
  await sql(
    `DELETE FROM artifact_image_references; INSERT INTO artifact_reference_backfill VALUES ('art_23456789abcd')`,
  )
  await rejected(offline, /"sqlstate":"P2501"/)
  const overlappingId = "art_222222222art_abcdefghijkm"
  await sql(`DELETE FROM artifact_reference_backfill;
    UPDATE artifacts SET text_content='${overlappingId}',size=octet_length('${overlappingId}') WHERE id='art_abcdef333333'`)
  await rejected(offline, /"sqlstate":"P2501"/)
  await sql(
    `UPDATE artifacts SET text_content='', size=0 WHERE id='art_abcdef333333'`,
  )
  // A stale epoch aborts the transaction after both migrations have run.
  await rejected(offline, /SPOOL_REVISION_EPOCH is older/, {
    SPOOL_REVISION_EPOCH: "2",
  })
  assert.deepEqual(await readLegacy(), legacy)
  assert.deepEqual(await archive(), previousArchive)
  assert.equal(await history(), previousHistory)

  const started = performance.now()
  const migrated = await run(offline)
  assert.equal(migrated.code, 0, migrated.stderr)
  const elapsed = performance.now() - started

  const readMigrated = () =>
    Promise.all([
      rows(
        `SELECT a.id,a.source_id,a.session_id,a.title,p.media_type,p.revision,p.size,p.text_content,p.binary_content,
        a.created_at,a.updated_at,p.share_token FROM artifacts a JOIN artifact_pages p ON p.artifact_id=a.id`,
        "id",
      ),
      rows(
        `SELECT ${expiredIdentityColumns} FROM artifacts WHERE expired_at IS NOT NULL`,
        "id",
      ),
      rows("SELECT * FROM artifact_owner", "artifact_id"),
    ])
  assert.deepEqual(await readMigrated(), expectedMigrated)
  assert.equal(await sql("SELECT count(*) FROM artifact_previews"), "0")
  assert.deepEqual(await archive(), previousArchive)
  assert.equal(await history(), previousHistory)
  assert.equal(
    await sql(`
    SELECT count(*), count(DISTINCT a.id), bool_and(a.title=p.title AND a.created_at=a.published_at
      AND p.id='page_' || substr(a.id,5) AND a.expired_at IS NULL)
    FROM artifacts a JOIN artifact_pages p ON p.artifact_id=a.id
  `),
    "4|4|t",
  )
  assert.equal(
    await sql("SELECT count(*) FROM artifacts WHERE expired_at IS NOT NULL"),
    "1",
  )
  assert.equal(
    await sql("SELECT max(version), count(*) FROM _sqlx_migrations"),
    "26|26",
  )
  assert.equal(
    await sql(
      `SELECT to_regclass('expired_artifacts') IS NULL, NOT EXISTS (
        SELECT 1 FROM pg_tables WHERE schemaname='public' AND left(tablename,7)='legacy_'
      )`,
    ),
    "t|t",
  )
  const repeated = await run(offline)
  assert.equal(repeated.code, 0, repeated.stderr)
  assert.deepEqual(await readMigrated(), expectedMigrated)
  assert.deepEqual(await archive(), previousArchive)

  await sql(
    `GRANT SELECT ON live_artifacts, artifact_owner, artifact_pages TO archive_reader`,
  )
  async function eligible() {
    const sweep = await run(["artifact", "sweep", "--dry-run"], {
      DATABASE_URL: reader.href,
    })
    assert.equal(sweep.code, 0, sweep.stderr)
    return JSON.parse(sweep.stdout).eligible.map(
      (entry: { artifact_id: string }) => entry.artifact_id,
    )
  }
  assert.deepEqual(await eligible(), ["art_abcdef333333"])
  await sql(
    `UPDATE artifact_owner SET grace_until=now()-interval '1 second' WHERE artifact_id='art_23456789abcd'`,
  )
  assert.deepEqual(await eligible(), ["art_23456789abcd", "art_abcdef333333"])
  await sql(
    `INSERT INTO artifacts (id,source_id,session_id,title) SELECT 'art_98765432aqps',id,'new-session','New' FROM sources`,
  )
  assert.match(
    await sql("SELECT ref FROM session_refs WHERE session_id='new-session'"),
    /^3\/\d+$/,
  )

  console.log(
    `PASS PostgreSQL ${await sql("SHOW server_version")} offline artifact conversion (${elapsed.toFixed(1)} ms)`,
  )
} finally {
  try {
    await postgres?.stop()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
