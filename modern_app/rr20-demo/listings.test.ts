import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { moderate, submit, submitFirm, type Actor } from '../rr8/reviews';
import { directoryEntries, publicRecruiterProfile, publicFirmProfile, publicJson, sitemapEntries } from './listings';

const SLUG = 'ab12cd34';
let firmId: number;
let candidates: Actor[] = [];
let moderator: Actor;

const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n, role_clarity: n } });

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  await insertRecruiter({ name: 'Synthetic Name', slug: SLUG });
  firmId = await insertCompany('Synthetic Firm');
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT 'rr20-listings-' || n, CASE WHEN n = 7 THEN 'moderator' ELSE 'candidate' END, now(), now()
    FROM generate_series(1, 7) n RETURNING id, role`);
  candidates = users.rows.filter(row => row.role === 'candidate').map(row => ({ userId: Number(row.id), role: 'candidate' as const }));
  moderator = { userId: Number(users.rows[6].id), role: 'moderator' as const };
});
afterAll(() => pool.end());

// Approve the first n candidate reviews for both targets.
async function approveFirst(target: 'recruiter' | 'firm', n: number) {
  const ids: number[] = [];
  for (const candidate of candidates.slice(0, n)) {
    const id = target === 'recruiter' ? await submit(candidate, await recruiterId(), score(4)) : await submitFirm(candidate, firmId, score(5));
    ids.push(id);
  }
  for (const id of ids) await moderate(moderator, id, 'approve');
}

async function recruiterId() {
  const { rows } = await pool.query('SELECT id::int AS id FROM recruiters WHERE public_slug = $1', [SLUG]);
  return Number(rows[0].id);
}

describe('threshold on every public surface', () => {
  it('hides aggregates below five distinct approved contributors everywhere at once', async () => {
    await approveFirst('recruiter', 4);
    await approveFirst('firm', 4);
    const meta = { verified: false };
    const hiddenProfile = { slug: SLUG, displayName: 'Synthetic Name', meta };
    expect(await publicRecruiterProfile(SLUG)).toEqual(hiddenProfile);
    expect(await publicFirmProfile(firmId)).toEqual({ id: firmId, displayName: 'Synthetic Firm' });
    expect(await publicJson('recruiter', SLUG)).toEqual(hiddenProfile);
    expect(await publicJson('firm', firmId)).toEqual({ id: firmId, displayName: 'Synthetic Firm' });
    // No directory card, JSON directory entry, sitemap key or firm row leaks a count or average.
    expect((await directoryEntries()).find(entry => entry.key === SLUG)).toMatchObject({ name: 'Synthetic Name', verified: false });
    expect((await directoryEntries()).find(entry => entry.key === SLUG)).not.toHaveProperty('average');
    expect(await directoryEntries('synthetic firm')).toEqual([
      { kind: 'firm', key: String(firmId), name: 'Synthetic Firm', subtitle: 'Recruiting firm', verified: true },
    ]);
    expect(await sitemapEntries()).toContainEqual({ kind: 'recruiter', key: SLUG });
    expect(await sitemapEntries()).toContainEqual({ kind: 'firm', key: String(firmId) });
  });

  it('publishes aggregates on every surface once the threshold is met', async () => {
    await approveFirst('recruiter', 5);
    await approveFirst('firm', 5);
    expect(await publicRecruiterProfile(SLUG)).toMatchObject({ count: 5, average: 4, dimensions: { responsiveness: 4, role_clarity: 4 } });
    expect(await publicJson('recruiter', SLUG)).toMatchObject({ count: 5, average: 4 });
    expect(await publicJson('firm', firmId)).toMatchObject({ count: 5, average: 5 });
    expect(await publicFirmProfile(firmId)).toMatchObject({ count: 5, average: 5 });
    expect((await directoryEntries()).find(entry => entry.key === SLUG)).toMatchObject({ average: 4, count: 5, verified: false });
  });

  it('reflects verification and firm membership in profile metadata', async () => {
    await pool.query(`UPDATE recruiters SET verified_at = now(), region = 'EU', company_id = $1 WHERE public_slug = $2`, [firmId, SLUG]);
    const profile = await publicRecruiterProfile(SLUG);
    expect(profile?.meta).toEqual({ region: 'EU', verified: true, companyName: 'Synthetic Firm', firmId });
    await pool.query('UPDATE recruiters SET verified_at = NULL WHERE public_slug = $1', [SLUG]);
    expect((await publicRecruiterProfile(SLUG))?.meta).toEqual({ region: 'EU', verified: false, companyName: 'Synthetic Firm', firmId });
  });
});
