import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { anonymousFirmListing, anonymousListing, moderate, submit, submitFirm, type Actor } from './reviews';
import { quarantine, liftQuarantine } from './quarantine';
import { quarterlyTrend, type TrendCell } from './trends';

let recruiter: number;
let candidates: Actor[];
let moderator: Actor;
const dated = (n: number, occurredAt: string) => ({ rating: n, dimensions: { responsiveness: n }, occurredAt });
const approve = (id: number) => moderate(moderator, id, 'approve');

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches CASCADE');
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  recruiter = await insertRecruiter({ name: 'Trend Recruiter', slug: 'TREND-0' });
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT 'rr10-trends-' || n, CASE WHEN n = 21 THEN 'moderator' ELSE 'candidate' END, now(), now()
    FROM generate_series(1, 21) n RETURNING id`);
  candidates = users.rows.slice(0, 20).map(row => ({ userId: Number(row.id), role: 'candidate' }));
  moderator = { userId: Number(users.rows[20].id), role: 'moderator' };
});
afterAll(() => pool.end());

describe('RR-10 quarterly trends', () => {
  it('returns null while the overall score is below the five-contributor threshold', async () => {
    for (let i = 0; i < 3; i++) await approve(await submit(candidates[i], recruiter, dated(4, '2026-02-0' + (i + 1))));
    expect(await quarterlyTrend('recruiter', 'TREND-0')).toBeNull();
    const firm = await insertCompany('Threshold Firm');
    const hiddenRecruiter = await insertRecruiter({ name: 'Threshold Sibling', slug: 'TREND-1', companyId: firm });
    for (let i = 0; i < 3; i++) await approve(await submit(candidates[i], hiddenRecruiter, dated(4, '2026-02-1' + (i + 1))));
    expect(await quarterlyTrend('firm', firm)).toBeNull();
  });

  it('publishes only quarter cells with five distinct contributors, oldest first', async () => {
    for (let i = 0; i < 5; i++) await approve(await submit(candidates[i], recruiter, dated(4, '2025-10-0' + (i + 1))));
    for (let i = 0; i < 4; i++) await approve(await submit(candidates[5 + i], recruiter, dated(2, '2026-01-0' + (i + 1))));
    for (let i = 0; i < 4; i++) await approve(await submit(candidates[9 + i], recruiter, dated(3, '2026-04-0' + (i + 1))));
    const cells = (await quarterlyTrend('recruiter', 'TREND-0'))?.cells as TrendCell[];
    expect(cells).toEqual([
      { label: 'Q4 2025', contributors: 5, average: 4 },
      { label: 'Q1 2026', contributors: null, average: null },
      { label: 'Q2 2026', contributors: null, average: null },
    ]);
  });

  it('suppresses the series when exactly one hidden group could be recovered by subtraction', async () => {
    // The overall publishes (nine contributors), but Q1 2026 is the only hidden group:
    // publishing Q4 2025 would let overall − Q4 recover Q1's exact count and average.
    for (let i = 0; i < 5; i++) await approve(await submit(candidates[i], recruiter, dated(4, '2025-10-0' + (i + 1))));
    for (let i = 0; i < 4; i++) await approve(await submit(candidates[5 + i], recruiter, dated(2, '2026-01-0' + (i + 1))));
    expect(await anonymousListing('TREND-0')).toEqual(expect.objectContaining({ slug: 'TREND-0', count: 9 }));
    expect(await quarterlyTrend('recruiter', 'TREND-0')).toBeNull();
    // The fifth Q1 contributor removes the hidden group, and the whole series publishes.
    await approve(await submit(candidates[9], recruiter, dated(2, '2026-01-05')));
    expect((await quarterlyTrend('recruiter', 'TREND-0'))?.cells).toEqual([
      { label: 'Q4 2025', contributors: 5, average: 4 },
      { label: 'Q1 2026', contributors: 5, average: 2 },
    ]);
  });

  it('counts undated reviews as one hidden group that never leaks into a quarter cell', async () => {
    for (let i = 0; i < 5; i++) await approve(await submit(candidates[i], recruiter, dated(5, '2026-01-0' + (i + 1))));
    await approve(await submit(candidates[5], recruiter, { rating: 1, dimensions: { responsiveness: 1 } }));
    // Only the undated group is hidden: overall minus Q1 would recover it exactly.
    expect(await anonymousListing('TREND-0')).toEqual(expect.objectContaining({ slug: 'TREND-0', count: 6 }));
    expect(await quarterlyTrend('recruiter', 'TREND-0')).toBeNull();
    // A below-threshold quarter joins it: two hidden groups pool ambiguously, so the
    // series publishes, and the undated rating of 1 stays out of the Q1 average.
    for (let i = 0; i < 4; i++) await approve(await submit(candidates[6 + i], recruiter, dated(2, '2026-04-0' + (i + 1))));
    expect((await quarterlyTrend('recruiter', 'TREND-0'))?.cells).toEqual([
      { label: 'Q1 2026', contributors: 5, average: 5 },
      { label: 'Q2 2026', contributors: null, average: null },
    ]);
    // Once Q2 publishes too, the undated review is the single hidden group again.
    await approve(await submit(candidates[10], recruiter, dated(2, '2026-04-05')));
    expect(await quarterlyTrend('recruiter', 'TREND-0')).toBeNull();
  });

  it('drops a quarter when its contributor is quarantined and restores it after approval', async () => {
    for (let i = 0; i < 5; i++) await approve(await submit(candidates[i], recruiter, dated(4, '2025-10-0' + (i + 1))));
    for (let i = 0; i < 5; i++) await approve(await submit(candidates[5 + i], recruiter, dated(2, '2026-01-0' + (i + 1))));
    expect((await quarterlyTrend('recruiter', 'TREND-0'))?.cells).toEqual([
      { label: 'Q4 2025', contributors: 5, average: 4 },
      { label: 'Q1 2026', contributors: 5, average: 2 },
    ]);
    // Quarantining one Q4 contributor drops the quarter to four — exactly one hidden
    // group — so the whole series is withheld even though the overall still publishes.
    await quarantine(moderator, candidates[0].userId, 'synthetic test quarantine');
    expect(await anonymousListing('TREND-0')).toEqual(expect.objectContaining({ slug: 'TREND-0', count: 9 }));
    expect(await quarterlyTrend('recruiter', 'TREND-0')).toBeNull();
    // Lifting the quarantine leaves the review pending; approving it restores the series.
    await liftQuarantine(moderator, candidates[0].userId);
    const demoted = (await pool.query(`SELECT r.id::int AS id FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id
      WHERE s.contributor_id = $1 AND r.status = 'pending'`, [candidates[0].userId])).rows;
    for (const row of demoted) await approve(row.id);
    expect((await quarterlyTrend('recruiter', 'TREND-0'))?.cells).toEqual([
      { label: 'Q4 2025', contributors: 5, average: 4 },
      { label: 'Q1 2026', contributors: 5, average: 2 },
    ]);
  });

  it('feeds a firm quarter only from published component and direct cells', async () => {
    const firm = await insertCompany('Rollup Firm');
    const publishedRecruiter = await insertRecruiter({ name: 'Rollup Published', slug: 'ROLLUP-P', companyId: firm });
    const hiddenRecruiter = await insertRecruiter({ name: 'Rollup Hidden', slug: 'ROLLUP-H', companyId: firm });
    for (let i = 0; i < 5; i++) await approve(await submit(candidates[i], publishedRecruiter, dated(4, '2025-10-0' + (i + 1))));
    // Four contributors review the sibling: below the threshold, so it stays out of the
    // firm base entirely and cannot shift the firm's quarter average.
    for (let i = 0; i < 4; i++) await approve(await submit(candidates[5 + i], hiddenRecruiter, dated(1, '2025-10-1' + (i + 1))));
    // Five different contributors review the firm directly, so that group publishes alone.
    for (let i = 0; i < 5; i++) await approve(await submitFirm(candidates[9 + i], firm, dated(5, '2025-10-0' + (i + 1))));
    expect((await quarterlyTrend('firm', firm))?.cells).toEqual([{ label: 'Q4 2025', contributors: 10, average: 4.5 }]);
    expect((await quarterlyTrend('recruiter', 'ROLLUP-H'))).toBeNull();
  });

  it('never feeds a firm quarter from a suppressed component series or a hidden component quarter', async () => {
    const firm = await insertCompany('Suppressed Firm');
    const component = await insertRecruiter({ name: 'Suppressed Component', slug: 'SUPPRESS-C', companyId: firm });
    // The component publishes its overall, but its own series is suppressed (one
    // hidden group), so none of its quarter cells may feed the firm's quarter cells.
    for (let i = 0; i < 5; i++) await approve(await submit(candidates[i], component, dated(4, '2026-01-0' + (i + 1))));
    for (let i = 0; i < 4; i++) await approve(await submit(candidates[5 + i], component, dated(2, '2026-04-0' + (i + 1))));
    expect(await anonymousFirmListing(firm)).toEqual(expect.objectContaining({ id: firm, count: 9 }));
    expect(await quarterlyTrend('recruiter', 'SUPPRESS-C')).toBeNull();
    // The firm publishes its overall; its two non-feeding quarter cells pool as two
    // hidden groups, so the series shows labels without values.
    expect((await quarterlyTrend('firm', firm))?.cells).toEqual([
      { label: 'Q1 2026', contributors: null, average: null },
      { label: 'Q2 2026', contributors: null, average: null },
    ]);
  });

  it('applies the same subtraction rule to a direct-only firm', async () => {
    const firm = await insertCompany('Direct Firm');
    for (let i = 0; i < 5; i++) await approve(await submitFirm(candidates[i], firm, dated(5, '2026-01-0' + (i + 1))));
    for (let i = 0; i < 4; i++) await approve(await submitFirm(candidates[5 + i], firm, dated(2, '2026-04-0' + (i + 1))));
    expect(await anonymousFirmListing(firm)).toEqual(expect.objectContaining({ id: firm, count: 9 }));
    expect(await quarterlyTrend('firm', firm)).toBeNull();
    await approve(await submitFirm(candidates[9], firm, dated(2, '2026-04-05')));
    expect((await quarterlyTrend('firm', firm))?.cells).toEqual([
      { label: 'Q1 2026', contributors: 5, average: 5 },
      { label: 'Q2 2026', contributors: 5, average: 2 },
    ]);
    // A direct group below the threshold alone publishes nothing at all.
    const quietFirm = await insertCompany('Quiet Firm');
    for (let i = 0; i < 4; i++) await approve(await submitFirm(candidates[i], quietFirm, dated(5, '2026-01-0' + (i + 1))));
    expect(await quarterlyTrend('firm', quietFirm)).toBeNull();
  });
});
