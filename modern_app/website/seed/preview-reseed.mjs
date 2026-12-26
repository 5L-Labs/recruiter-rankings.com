#!/usr/bin/env node
// Resets the disposable preview database to the fixture snapshot (RR-10 item 1).
//
// The sign-in personas are a fixed demo fixture: accounts created through the sign-up
// form are never listed in the picker, but they do accumulate in the database during a
// walkthrough. This script wipes the database and re-applies the exact committed
// snapshot (preview-seed.sql.gz — everything the provisioner builds from the approved
// synthetic dump), then runs the RR-31 fixture step (rr31-fixture.mjs): the snapshot
// predates migrations 0002-0007, so the store is below the migration head right
// after the reset and the fixture skips there — it lands on the first boot after
// the runbook's baseline+migrate (docs/BACKUP-RESTORE.md §1), the same operator
// step the reply tables and the RR-23 cleanup state below need. Nothing else can:
// it refuses to run without the confirmation below, refuses any database the preview
// seed does not recognize, and refuses a snapshot whose hash does not match the
// committed value.
//
// Gated, deliberately: RR20_PREVIEW_RESEED_CONFIRM must equal SNAPSHOT_SHA256 (the
// committed hash in this file and in preview-seed.mjs — they change together). The
// wipe and the reload run inside one transaction, so a failure leaves the database
// exactly as it was.
//
//   DATABASE_URL=... RR20_PREVIEW_RESEED_CONFIRM=<SNAPSHOT_SHA256> node seed/preview-reseed.mjs
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import pg from 'pg';
import { ensureRr31Fixture } from './rr31-fixture.mjs';

const SOURCE_DUMP_SHA256 = '9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f';
const SNAPSHOT_SHA256 = '0ce1905009c6e31ef85c27bf5a24bd93b732516c6f8383b2b6c7f8f137bcc4a6';
const CONFIRM_ENV = 'RR20_PREVIEW_RESEED_CONFIRM';

async function main() {
  const confirm = process.env[CONFIRM_ENV];
  if (confirm !== SNAPSHOT_SHA256)
    throw new Error(`this wipes the database and reloads the demo fixture; set ${CONFIRM_ENV} to the committed snapshot SHA-256 to confirm`);

  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    // Only a database this fixture recognizes may be wiped: our conversion marker (or an
    // empty public schema). Anything else — a different marker, tables without the marker —
    // is refused, so the script can never drop a database it does not own.
    const state = await client.query(`SELECT to_regclass('public.rr8_conversion') AS marker,
      to_regclass('public.rr8_slots') AS slots`);
    if (state.rows[0].marker && state.rows[0].slots) {
      const marker = await client.query('SELECT source_sha256 FROM public.rr8_conversion LIMIT 1');
      if (marker.rows[0]?.source_sha256 !== SOURCE_DUMP_SHA256)
        throw new Error('the database holds a different conversion marker than the approved synthetic dump; refusing to touch it');
    } else if (state.rows[0].marker || state.rows[0].slots) {
      throw new Error('the database holds a schema the preview seed does not recognize; refusing to touch it');
    } else {
      const others = await client.query(`SELECT count(*)::int AS n FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`);
      if (others.rows[0].n > 0)
        throw new Error('the database holds tables the preview seed does not recognize; refusing to touch it');
    }

    const snapshot = await readFile(new URL('./preview-seed.sql.gz', import.meta.url));
    const sha256 = createHash('sha256').update(snapshot).digest('hex');
    if (sha256 !== SNAPSHOT_SHA256)
      throw new Error(`preview-seed.sql.gz hash mismatch (expected ${SNAPSHOT_SHA256}, got ${sha256}); refusing to apply`);

    // psql-only meta-commands in the dump header are not SQL; everything else is.
    const sql = gunzipSync(snapshot).toString('utf8')
      .split('\n').filter(line => !line.startsWith('\\')).join('\n');
    await client.query('BEGIN');
    try {
      await client.query('DROP SCHEMA public CASCADE');
      await client.query('CREATE SCHEMA public');
      await client.query(sql);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    // RR-31: the store is at snapshot level here, so the fixture step skips (with
    // a log naming the operator step) and the fixture lands on the first boot
    // after the runbook's baseline+migrate — the same step the reply tables and
    // the RR-23 cleanup state above need.
    await ensureRr31Fixture(client);
    const counts = await client.query(`SELECT (SELECT count(*) FROM public.rr8_reviews)::int AS reviews,
      (SELECT count(*) FROM public.rr20_demo_profiles WHERE fixture)::int AS fixture_personas,
      (SELECT count(*) FROM public.users)::int AS users`);
    const row = counts.rows[0];
    console.log(`preview-reseed: restored the committed fixture snapshot (${row.reviews} reviews, ${row.fixture_personas} fixture personas, ${row.users} users)`);
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error(`preview-reseed: ${error.message}`);
  process.exit(1);
});
