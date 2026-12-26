#!/usr/bin/env node
// Boots the hosted synthetic preview with its data (RR-23). The service start command
// runs this once per boot, before next start: idempotent, transactional, fail-closed.
//
// The snapshot is the fully provisioned synthetic preview database — everything the
// provisioner builds from the approved synthetic dump (source SHA-256 below, manifest
// in ../CONVERSION-MANIFEST.md): the legacy tables, RR-8 storage, demo tables and RR-9
// tables, including the seeded owner moderator. It is a pg_dump plain-SQL file,
// gzipped, applied with the pg driver (no psql in the service image).
//
// It only ever applies into an empty database, and only this snapshot (verified by
// hash before anything runs, and by the conversion marker after):
//   - empty database (no rr8 tables)            -> apply, inside one transaction
//   - this snapshot's marker row already present -> already seeded, skip
//   - any other schema, or a different marker   -> refuse, boot fails, nothing touched
//
// RR-31: the deterministic fixture supplement (rr31-fixture-supplement.sql) rides
// along on every boot, after the snapshot step on both paths above. It is not part
// of the snapshot itself — the snapshot stays the provisioner's output — and the
// snapshot predates migrations 0002-0007, so a fresh load is always below the
// migration head: the fixture step skips there (rr31-fixture.mjs, with a log
// naming the operator step) and applies itself on the first boot after the
// runbook's baseline+migrate (docs/BACKUP-RESTORE.md §1). A store already at head
// picks the fixture up on the first boot after this code deploys, and a
// preview-reseed.mjs reset restores it through the same step once that migrate
// has run.
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import pg from 'pg';
import { ensureRr31Fixture } from './rr31-fixture.mjs';

const SOURCE_DUMP_SHA256 = '9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f';
const SNAPSHOT_SHA256 = '0ce1905009c6e31ef85c27bf5a24bd93b732516c6f8383b2b6c7f8f137bcc4a6';

async function main() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const state = await client.query(`SELECT to_regclass('public.rr8_conversion') AS marker,
      to_regclass('public.rr8_slots') AS slots`);
    if (state.rows[0].marker && state.rows[0].slots) {
      const marker = await client.query('SELECT source_sha256 FROM public.rr8_conversion LIMIT 1');
      if (marker.rows[0]?.source_sha256 !== SOURCE_DUMP_SHA256)
        throw new Error('the database holds a different conversion marker than the approved synthetic dump; refusing to touch it');
      const counts = await client.query(`SELECT (SELECT count(*) FROM public.rr8_reviews)::int AS reviews,
        (SELECT count(*) FROM public.users)::int AS users`);
      console.log(`preview-seed: already seeded (${counts.rows[0].reviews} reviews, ${counts.rows[0].users} users); nothing to do`);
      // RR-31: an already-seeded database still owes itself the deterministic
      // fixture; it applies here on the first boot after this code deploys —
      // once the store is at head, a no-op skip with a log until then — and
      // skips in one query on every boot after.
      await ensureRr31Fixture(client);
      return;
    }
    if (state.rows[0].marker || state.rows[0].slots)
      throw new Error('the database holds a schema the preview seed does not recognize; refusing to touch it');

    const snapshot = await readFile(new URL('./preview-seed.sql.gz', import.meta.url));
    const sha256 = createHash('sha256').update(snapshot).digest('hex');
    if (sha256 !== SNAPSHOT_SHA256)
      throw new Error(`preview-seed.sql.gz hash mismatch (expected ${SNAPSHOT_SHA256}, got ${sha256}); refusing to apply`);
    // psql-only meta-commands in the dump header are not SQL; everything else is.
    const sql = gunzipSync(snapshot).toString('utf8')
      .split('\n').filter(line => !line.startsWith('\\')).join('\n');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    const counts = await client.query(`SELECT (SELECT count(*) FROM public.rr8_reviews)::int AS reviews,
      (SELECT count(*) FROM public.rr8_metrics)::int AS metrics, (SELECT count(*) FROM public.users)::int AS users`);
    const row = counts.rows[0];
    console.log(`preview-seed: applied the synthetic snapshot (${row.reviews} reviews, ${row.metrics} metrics, ${row.users} users)`);
    // RR-31: the deterministic fixture rides along on a fresh snapshot load too —
    // a no-op skip with a log here, because the just-loaded snapshot is always
    // below the migration head; the runbook's baseline+migrate
    // (docs/BACKUP-RESTORE.md §1) brings it to head and the next boot applies.
    await ensureRr31Fixture(client);
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error(`preview-seed: ${error.message}`);
  process.exit(1);
});
