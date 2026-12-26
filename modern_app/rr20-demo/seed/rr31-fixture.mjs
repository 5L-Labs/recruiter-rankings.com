// RR-31: the deterministic fixture's boot-time apply step, shared by the two seed
// scripts. preview-seed.mjs runs it at every service start — after a fresh snapshot
// load and on an already-seeded database alike — and preview-reseed.mjs runs it right
// after restoring the snapshot, so the fixture also re-applies by itself after a
// reset.
//
// The supplement refuses a second apply through its own guard; the check below lets
// the ordinary boot path skip quietly instead, and keeps every other refusal
// fail-closed: a database the supplement will not take fails the whole boot, so a
// half-provisioned preview can never come up looking healthy.
import { readFile } from 'node:fs/promises';

export async function ensureRr31Fixture(client) {
  const present = await client.query(
    `SELECT count(*)::int AS n FROM public.users
     WHERE email_hmac LIKE 'rr31-supplement-%' OR email_hmac LIKE 'rr31-owner-%'`);
  if (present.rows[0].n > 0) {
    console.log('rr31-fixture: the deterministic fixture is already present; nothing to do');
    return false;
  }
  const sql = await readFile(new URL('./rr31-fixture-supplement.sql', import.meta.url), 'utf8');
  // One transaction: the supplement's temp tables are ON COMMIT DROP, so it must
  // run inside an explicit BEGIN/COMMIT on this one connection.
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  const counts = await client.query(`SELECT
    (SELECT count(*)::int FROM public.users WHERE email_hmac LIKE 'rr31-%') AS personas,
    (SELECT count(*)::int FROM public.rr8_reviews rv
      JOIN public.rr8_slots s ON s.id = rv.slot_id
      WHERE s.contributor_id IN (SELECT id FROM public.users WHERE email_hmac LIKE 'rr31-%')) AS reviews`);
  const row = counts.rows[0];
  console.log(`rr31-fixture: applied the deterministic fixture (${row.personas} fixture personas, ${row.reviews} reviews)`);
  return true;
}
