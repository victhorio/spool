import assert from "node:assert/strict"
import { SQL } from "bun"
import { waitFor } from "./command"

// Run on the disposable upgraded archive. The last case advances its epoch.
export async function validateSessionRefs(address: string) {
  const db = new SQL(`postgres://spool:local-spool-only@${address}/blood_migration`)
  try {
    const [{ id: source }] = await db`SELECT id FROM sources WHERE label='legacy'`
    const [{ id: other }] = await db`INSERT INTO sources (id,label,token_hash)
      VALUES (gen_random_uuid(),'other',sha256('other')) RETURNING id`
    async function capture(tx: SQL, owner: string, id: string) {
      await tx`SET LOCAL lock_timeout='2s'`
      await tx`SET LOCAL spool.archive_writer='1'`
      await tx`SET LOCAL spool.revision_epoch='3'`
      await tx`INSERT INTO sessions (source_id,session_id,revision,format,info,info_sha256,upstream_version,collector_version,captured_at)
        VALUES (${owner},${id},next_archive_revision(0),'opencode.v2','{}',sha256('{}'),'fixture','fixture',now())`
    }

    // Hold both transactions open where the server would be ingesting messages
    // or parsing a document. An unrelated first capture must still commit.
    await db.begin(async upload => {
      await upload`INSERT INTO artifacts (id,source_id,session_id,title,media_type,revision,size,text_content)
        VALUES ('art_012345678901',${source},'upload','Fixture','text/markdown',1,1,'x')`
      await db.begin(async snapshot => {
        await capture(snapshot, source, "slow")
        await db.begin(tx => capture(tx, other, "slow"))
      })
    })
    const slow = await db<{ ref: string }[]>`SELECT ref FROM session_refs WHERE session_id IN ('slow','upload')`
    assert.equal(new Set(slow.map(({ ref }) => ref)).size, 3)

    // Pause A between its own claim and its parent claim. Once B waits on A,
    // A must still be able to claim B. Without transaction-wide ordering the
    // two writers deadlock here, even if each statement sorts its claims.
    using a = await db.reserve()
    using b = await db.reserve()
    await a`BEGIN`
    await capture(a, source, "left")
    await a`SET CONSTRAINTS ALL IMMEDIATE`
    await b`BEGIN`
    await capture(b, source, "right")
    await b`UPDATE sessions SET parent_id='left',fork_id='common' WHERE source_id=${source} AND session_id='right'`
    const [{ pid }] = await b`SELECT pg_backend_pid() AS pid`
    const pending = b`COMMIT`.execute()
    try {
      await waitFor("crossed first claims", async () => {
        const [row] = await a`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid})) AS blocked`
        return row.blocked || undefined
      }, 1500)
      await a`UPDATE sessions SET parent_id='right',fork_id='common' WHERE source_id=${source} AND session_id='left'`
      await a`COMMIT`
      await pending
    } catch (error) {
      await a`ROLLBACK`
      await Promise.allSettled([pending])
      throw error
    }
    const crossed = await db<{ session_id: string; ref: string }[]>`SELECT session_id,ref FROM session_refs
      WHERE source_id=${source} AND session_id IN ('left','right','common') ORDER BY session_id`
    assert.deepEqual(crossed.map(({ session_id }) => session_id), ["common", "left", "right"])
    assert.equal(new Set(crossed.map(({ ref }) => ref)).size, 3)

    await assert.rejects(db.begin(async tx => {
      await capture(tx, source, "stale")
      await db.begin(async migration => {
        await migration`SET LOCAL lock_timeout='2s'`
        await migration`UPDATE archive_revision_state SET epoch=4`
      })
    }), /allocator epoch/)
    assert.equal((await db`SELECT 1 FROM sessions WHERE session_id='stale'`).length, 0)
    assert.equal((await db`SELECT 1 FROM session_refs WHERE session_id='stale'`).length, 0)
  } finally {
    await db.close()
  }
}
