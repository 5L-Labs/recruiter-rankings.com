// RR-11: the fingerprint verifier's own contract — canonical output for identical
// states, and every health problem it promises to catch actually surfaces.
import { readFile } from 'node:fs/promises';
import { beforeAll, expect, it } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { collectFingerprint } from './verify-store';

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  // Whatever earlier files left in the shared test database changes the public
  // surface below; fingerprint an empty store for deterministic assertions.
  await resetDb();
});

it('fingerprints tables, constraints and the public surface with no problems on a healthy store', async () => {
  const fingerprint = await collectFingerprint();
  expect(fingerprint.problems).toEqual([]);
  expect(Object.keys(fingerprint)).toEqual(['tables', 'constraints', 'publicState', 'problems']);
  for (const table of ['rr8_slots', 'rr8_reviews', 'rr8_metrics', 'rr8_submissions', 'rr8_replies', 'rr8_reply_decisions', 'rr8_reply_tokens'])
    expect(fingerprint.tables[table]).toBe(0);
  expect(fingerprint.publicState).toMatchObject({ replies: [] });
  expect(fingerprint.constraints.filter(c => c.type === 'p').length).toBeGreaterThan(0);
  // Canonical output: two runs over the same state serialize byte-identically.
  expect(JSON.stringify(await collectFingerprint())).toBe(JSON.stringify(fingerprint));
});

it('surfaces an unvalidated constraint and a missing core table as problems', async () => {
  await pool.query('DROP TABLE IF EXISTS rr_verify_probe_child, rr_verify_probe CASCADE');
  await pool.query('CREATE TABLE rr_verify_probe (id integer PRIMARY KEY)');
  await pool.query('CREATE TABLE rr_verify_probe_child (pid integer)');
  await pool.query('ALTER TABLE rr_verify_probe_child ADD FOREIGN KEY (pid) REFERENCES rr_verify_probe(id) NOT VALID');
  await pool.query('DROP TABLE rr8_metrics');
  try {
    const fingerprint = await collectFingerprint();
    expect(fingerprint.problems).toContain('constraint rr_verify_probe_child_pid_fkey is not validated');
    expect(fingerprint.problems).toContain('missing core table rr8_metrics');
  } finally {
    await pool.query('DROP TABLE IF EXISTS rr_verify_probe_child, rr_verify_probe CASCADE');
    await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
    await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  }
  expect((await collectFingerprint()).problems).toEqual([]);
});
