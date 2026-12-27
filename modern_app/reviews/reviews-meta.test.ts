import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { anonymousFirmListing, anonymousListing, edit, eligibleAggregates, invalidatePublicAggregates, moderate, submit, submitFirm, type Actor } from './reviews';
let recruiter: number;
let firm: number;
let candidates: Actor[];
let moderator: Actor;
const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n } });
const hidden = { slug: 'RR-0002', displayName: 'Synthetic Name' };
const firmHidden = (id: number) => ({ id, displayName: 'Synthetic Firm' });
// The public aggregate always exposes every category on the list, null where a
// category is below the five-contributor threshold. Spelled out literally so a list
// change that drops a key fails here instead of silently passing.
const nullDims = { expectation_management: null, job_match_quality: null, professionalism_respect: null,
  role_clarity: null };
beforeAll(async () => {
  await dropTestTables(pool);
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0002' });
  firm = await insertCompany('Synthetic Firm');
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT 'rr20-meta-' || n, CASE WHEN n = 7 THEN 'moderator' ELSE 'candidate' END, now(), now()
    FROM generate_series(1, 7) n RETURNING id, role`);
  candidates = users.rows.filter(row => row.role === 'candidate').map(row => ({ userId: Number(row.id), role: 'candidate' }));
  moderator = { userId: Number(users.rows[6].id), role: 'moderator' };
});
afterAll(() => pool.end());

describe('RR-8 submission context carried into the store', () => {
  it('persists the structured context and keeps it through approval and edits', async () => {
    const input = { rating: 4, dimensions: { responsiveness: 4, role_clarity: 5 }, occurredAt: '2026-11-20', outcome: 'hired', wouldRecommend: true };
    const id = await submit(candidates[0], recruiter, input);
    const stored = await pool.query('SELECT occurred_at::text, outcome, would_recommend, import_batch_id FROM rr8_reviews WHERE id = $1', [id]);
    expect(stored.rows[0]).toEqual({ occurred_at: '2026-11-20', outcome: 'hired', would_recommend: true, import_batch_id: null });
    await moderate(moderator, id, 'approve');
    await edit(candidates[0], id, { ...input, occurredAt: '2026-11-21', outcome: 'ghosted', wouldRecommend: false });
    const edited = await pool.query('SELECT status, occurred_at::text, outcome, would_recommend FROM rr8_reviews WHERE id = $1', [id]);
    expect(edited.rows[0]).toEqual({ status: 'pending', occurred_at: '2026-11-21', outcome: 'ghosted', would_recommend: false });
    await moderate(moderator, id, 'approve');
    await edit(candidates[0], id, { rating: 2, dimensions: { responsiveness: 2 }, occurredAt: '2026-11-22' });
    const partial = await pool.query('SELECT occurred_at::text, outcome, would_recommend FROM rr8_reviews WHERE id = $1', [id]);
    expect(partial.rows[0]).toEqual({ occurred_at: '2026-11-22', outcome: 'ghosted', would_recommend: false });
  });

  it('rejects context that is impossible or out of range before anything is written', async () => {
    const base = { rating: 4, dimensions: { responsiveness: 4 } };
    await expect(submit(candidates[0], recruiter, { ...base, occurredAt: '2026-02-30' })).rejects.toThrow('Invalid occurred date');
    await expect(submit(candidates[0], recruiter, { ...base, occurredAt: '2026-13-01' })).rejects.toThrow('Invalid occurred date');
    await expect(submit(candidates[0], recruiter, { ...base, occurredAt: '20-01-02' })).rejects.toThrow('Invalid occurred date');
    await expect(submit(candidates[0], recruiter, { ...base, occurredAt: '2026-1-2' })).rejects.toThrow('Invalid occurred date');
    await expect(submit(candidates[0], recruiter, { ...base, outcome: 'promoted' })).rejects.toThrow('Invalid outcome');
    await expect(submit(candidates[0], recruiter, { ...base, wouldRecommend: 'yes' as unknown as boolean })).rejects.toThrow('Invalid would-recommend');
    await expect(submit(candidates[0], recruiter, { rating: 0, dimensions: { responsiveness: 4 } })).rejects.toThrow('Invalid rating');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(0);
    await expect(submit(candidates[0], recruiter, { rating: 4, dimensions: { responsiveness: 4 }, occurredAt: undefined, outcome: undefined, wouldRecommend: undefined }))
      .resolves.toBeGreaterThan(0);
    await expect(submit(candidates[0], recruiter, { ...base, occurredAt: '2026-02-30' })).rejects.toThrow('Invalid occurred date');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_submissions')).rows[0].count).toBe(1);
  });

  it('accepts all four legacy outcomes and omitted context', async () => {
    for (const [index, outcome] of ['hired', 'declined_offer', 'ghosted', 'still_interviewing'].entries()) {
      const id = await submitFirm(candidates[index], firm, { rating: 5, dimensions: { responsiveness: 5 }, outcome });
      await moderate(moderator, id, 'approve');
    }
    const id = await submitFirm(candidates[4], firm, score(5));
    await moderate(moderator, id, 'approve');
    const stored = await pool.query(`SELECT outcome, occurred_at, would_recommend FROM rr8_reviews r
      JOIN rr8_slots s ON s.id = r.slot_id WHERE s.company_id = $1 ORDER BY r.id`, [firm]);
    expect(stored.rows.map(row => row.outcome)).toEqual(['hired', 'declined_offer', 'ghosted', 'still_interviewing', null]);
    expect(stored.rows.map(row => row.occurred_at)).toEqual([null, null, null, null, null]);
    expect(stored.rows.map(row => row.would_recommend)).toEqual([null, null, null, null, null]);
    expect(await anonymousFirmListing(firm)).toEqual({ ...firmHidden(firm), count: 5, average: 5, dimensions: { ...nullDims, responsiveness: 5 } });
  });
});

describe('RR-19 quarantine effect on the public store', () => {
  beforeEach(async () => {
    for (const candidate of candidates.slice(0, 5)) {
      const id = await submit(candidate, recruiter, score(4));
      await moderate(moderator, id, 'approve');
    }
  });

  it('removes every contribution of a quarantined account from all public surfaces', async () => {
    expect(await anonymousListing('RR-0002')).toEqual({ ...hidden, count: 5, average: 4, dimensions: { ...nullDims, responsiveness: 4 } });
    expect(await eligibleAggregates()).toEqual([{ kind: 'recruiter', id: recruiter, count: 5, average: 4 }]);
    await pool.query(`INSERT INTO rr8_quarantines (user_id, reason, quarantined_by) VALUES ($1, 'test quarantine', $2)`,
      [candidates[0].userId, moderator.userId]);
    // The insert above writes the quarantine row the way an out-of-band writer would,
    // bypassing the store's quarantine() — so it must also drop the memoized public
    // aggregates the way that writer is responsible for doing.
    invalidatePublicAggregates();
    expect(await anonymousListing('RR-0002')).toEqual(hidden);
    expect(await eligibleAggregates()).toEqual([]);
    await expect(submitFirm(candidates[0], firm, score(3))).rejects.toThrow('Quarantined');
    await expect(submitFirm(candidates[1], firm, score(3))).resolves.toBeGreaterThan(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_submissions WHERE contributor_id = $1', [candidates[0].userId])).rows[0].count).toBe(1);
  });

  it('hides quarantined contributions even when a moderator approves them mid-quarantine', async () => {
    const pending = await submitFirm(candidates[1], firm, score(2));
    await pool.query(`INSERT INTO rr8_quarantines (user_id, reason, quarantined_by) VALUES ($1, 'test quarantine', $2)`,
      [candidates[1].userId, moderator.userId]);
    await moderate(moderator, pending, 'approve');
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [pending])).rows[0].status).toBe('approved');
    expect(await anonymousFirmListing(firm)).toEqual(firmHidden(firm));
    expect(await anonymousListing('RR-0002')).toEqual(hidden);
    expect(await eligibleAggregates()).toEqual([]);
  });

  it('suppresses the target below the threshold while quarantined and restores it once lifted', async () => {
    await pool.query(`INSERT INTO rr8_quarantines (user_id, reason, quarantined_by) VALUES ($1, 'test quarantine', $2)`,
      [candidates[0].userId, moderator.userId]);
    expect(await anonymousListing('RR-0002')).toEqual(hidden);
    expect(await eligibleAggregates()).toEqual([]);
    await pool.query(`UPDATE rr8_quarantines SET lifted_at = clock_timestamp(), lifted_by = $1 WHERE user_id = $2`, [moderator.userId, candidates[0].userId]);
    // Raw SQL again: the lift bypasses liftQuarantine(), so it drops the memo the
    // same way the first out-of-band write above must.
    invalidatePublicAggregates();
    expect(await anonymousListing('RR-0002')).toEqual({ ...hidden, count: 5, average: 4, dimensions: { ...nullDims, responsiveness: 4 } });
    expect(await eligibleAggregates()).toEqual([{ kind: 'recruiter', id: recruiter, count: 5, average: 4 }]);
  });
});
