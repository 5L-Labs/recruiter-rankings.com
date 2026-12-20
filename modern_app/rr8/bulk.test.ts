import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { anonymousListing, moderate, submit, type Actor } from './reviews';
import { approveAllFromBatch, importCsv, parseCsv, COLUMNS } from './bulk';
let recruiter: number;
let firm: number;
let candidates: Actor[];
let moderator: Actor;
const hmacs = (count: number) => Array.from({ length: count }, (_, index) => `rr20-bulk-${index + 1}`);
const hidden = { slug: 'RR-0004', displayName: 'Synthetic Name' };
// The public aggregate always exposes all eight dimension keys, null where a dimension
// is below the five-contributor threshold. Spelled out literally so a store change that
// drops a key fails here instead of silently passing.
const nullDims = { candidate_understanding: null, fairness_inclusivity: null, feedback_quality: null,
  job_match_quality: null, professionalism_respect: null, role_clarity: null, timeline_management: null };
beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0004' });
  firm = await insertCompany('Synthetic Firm');
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT h, CASE WHEN n = 8 THEN 'moderator' ELSE 'candidate' END, now(), now()
    FROM unnest($1::text[]) WITH ORDINALITY AS t(h, n) RETURNING id, role`, [hmacs(8)]);
  candidates = users.rows.filter(row => row.role === 'candidate').map(row => ({ userId: Number(row.id), role: 'candidate' }));
  moderator = { userId: Number(users.rows[7].id), role: 'moderator' };
});
afterAll(() => pool.end());

const header = () => COLUMNS.join(',');
const row = (values: Partial<Record<string, string>>) => {
  const cells = COLUMNS.map(column => values[column] ?? '');
  return cells.join(',');
};
const csv = (rows: string[]) => [header(), ...rows].join('\n');

describe('RR-18 CSV parsing', () => {
  it('parses RFC 4180 quoting, CRLF endings and skips blank lines', () => {
    expect(parseCsv('a,b\nc,d')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(parseCsv('a,b\r\nc,d')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(parseCsv('"a,one","b ""quoted"""\n"c",d')).toEqual([['a,one', 'b "quoted"'], ['c', 'd']]);
    expect(parseCsv('a,b\n\nc,d\n')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(parseCsv('a,b')).toEqual([['a', 'b']]);
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('"multi\nline",b')).toEqual([['multi\nline', 'b']]);
  });
});

describe('RR-18 bulk import', () => {
  it('is denied for anyone but a moderator', async () => {
    const report = csv([row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-1', overall: '4', responsiveness: '4' })]);
    await expect(importCsv(candidates[0], 'reviews.csv', report)).rejects.toThrow('Forbidden');
    await expect(approveAllFromBatch(candidates[0], 1)).rejects.toThrow('Forbidden');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_import_batches')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(0);
  });

  it('rejects the whole upload when the header, size or row count is wrong', async () => {
    const body = row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-1', overall: '4', responsiveness: '4' });
    await expect(importCsv(moderator, 'reviews.csv', 'target_kind,target\nrecruiter,RR-0004')).rejects.toThrow('Header must be exactly');
    await expect(importCsv(moderator, 'reviews.csv', header())).rejects.toThrow('at least one data row');
    await expect(importCsv(moderator, 'reviews.csv', csv([]))).rejects.toThrow('at least one data row');
    await expect(importCsv(moderator, 'reviews.csv', 'not,a,header\n' + body)).rejects.toThrow('Header must be exactly');
    const reordered = [...COLUMNS.slice(0, 3).reverse(), ...COLUMNS.slice(3)].join(',');
    await expect(importCsv(moderator, 'reviews.csv', reordered + '\n' + body)).rejects.toThrow('Header must be exactly');
    await expect(importCsv(moderator, 'reviews.csv', 'a'.repeat(1_000_001))).rejects.toThrow('larger than 1MB');
    const tooMany = csv(Array.from({ length: 5001 }, () => body)).slice(0, 500_000);
    await expect(importCsv(moderator, 'reviews.csv', tooMany)).rejects.toThrow('row limit');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_import_batches')).rows[0].count).toBe(0);
  });

  it('lands valid rows as pending through the store and reports every rejected row', async () => {
    await pool.query(`INSERT INTO rr8_quarantines (user_id, reason, quarantined_by) VALUES ($1, 'imported spam', $2)`,
      [candidates[6].userId, moderator.userId]);
    for (let i = 0; i < 10; i++) await pool.query('INSERT INTO rr8_submissions (contributor_id, submitted_at) VALUES ($1, clock_timestamp())', [candidates[5].userId]);
    const content = csv([
      // 1 (line 2): fully specified valid row against a firm.
      row({ target_kind: 'firm', target: String(firm), contributor: 'rr20-bulk-1', overall: '5', occurred_at: '2026-11-28', outcome: 'hired', would_recommend: 'true', responsiveness: '5', role_clarity: '4' }),
      // 2: minimal valid row for a recruiter.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-2', overall: '4', responsiveness: '4' }),
      // 3: unknown recruiter slug.
      row({ target_kind: 'recruiter', target: 'RR-9999', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '4' }),
      // 4: unknown firm id.
      row({ target_kind: 'firm', target: '999999999', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '4' }),
      // 5: firm id that is not a number.
      row({ target_kind: 'firm', target: 'abc', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '4' }),
      // 6: bad target kind.
      row({ target_kind: 'company', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '4' }),
      // 7: unknown contributor.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-77', overall: '4', responsiveness: '4' }),
      // 8: moderator account used as contributor.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-8', overall: '4', responsiveness: '4' }),
      // 9: quarantined contributor.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-7', overall: '4', responsiveness: '4' }),
      // 10: contributor at the rolling submission limit.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-6', overall: '4', responsiveness: '4' }),
      // 11: bad overall.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '4.5', responsiveness: '4' }),
      // 12: overall out of range.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '6', responsiveness: '4' }),
      // 13: bad dimension score.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '0' }),
      // 14: no dimension at all.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '4' }),
      // 15: impossible calendar date.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '4', occurred_at: '2026-02-30' }),
      // 16: bad outcome.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '4', outcome: 'promoted' }),
      // 17: bad would_recommend.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-3', overall: '4', responsiveness: '4', would_recommend: 'maybe' }),
      // 18: wrong column count.
      'recruiter,RR-0004,rr20-bulk-3,4',
      // 19: duplicate contributor/recruiter pair within the same batch.
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-2', overall: '5', responsiveness: '5' }),
    ]);
    const report = await importCsv(moderator, 'batch.csv', content);
    expect(report.duplicateBatch).toBe(false);
    expect(report.accepted).toBe(2);
    expect(report.rejected.map(({ line }) => line)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(report.rejected.map(({ reason }) => reason)).toEqual([
      'unknown recruiter "RR-9999"',
      'unknown firm "999999999"',
      'firm id must be a number',
      'target_kind must be recruiter or firm',
      'unknown contributor',
      'contributor is not a reviewer',
      'contributor is quarantined',
      'Submission limit',
      'overall must be an integer from 1 to 5',
      'overall must be an integer from 1 to 5',
      'responsiveness must be an integer from 1 to 5',
      'at least one dimension score is required',
      'invalid occurred date (YYYY-MM-DD)',
      'invalid outcome',
      'would_recommend must be true or false',
      'expected 15 columns, found 4',
      'Duplicate',
    ]);
    const batch = (await pool.query('SELECT id::int, batch_hash, filename, imported_by::int, accepted_count, rejected_count FROM rr8_import_batches')).rows[0];
    expect(batch).toMatchObject({ id: report.batchId, filename: 'batch.csv', imported_by: moderator.userId, accepted_count: 2, rejected_count: 17 });
    expect(batch.batch_hash).toBe(report.batchHash);
    const reviews = (await pool.query(`SELECT r.id::int, r.status, r.occurred_at::text, r.outcome, r.would_recommend, r.import_batch_id::int, s.company_id::int
      FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id ORDER BY r.id`)).rows;
    expect(reviews).toHaveLength(2);
    expect(reviews.every(review => review.status === 'pending' && review.import_batch_id === report.batchId)).toBe(true);
    expect(reviews[0]).toMatchObject({ occurred_at: '2026-11-28', outcome: 'hired', would_recommend: true, company_id: firm });
    expect(reviews[1]).toMatchObject({ occurred_at: null, outcome: null, would_recommend: null });
    expect(await anonymousListing('RR-0004')).toEqual(hidden);
    const audit = (await pool.query('SELECT action, actor_id::int, subject_type, subject_id::int, notes FROM rr8_audit_actions')).rows;
    expect(audit).toEqual([{ action: 'bulk_import', actor_id: moderator.userId, subject_type: 'ImportBatch', subject_id: report.batchId,
      notes: { hash: report.batchHash, filename: 'batch.csv', accepted: 2, rejected: 17, rejectedRows: report.rejected } }]);
  });

  it('imports the same file only once, and a different file as a new batch', async () => {
    const first = row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-1', overall: '4', responsiveness: '4' });
    const report = await importCsv(moderator, 'batch.csv', csv([first]));
    expect(report).toMatchObject({ accepted: 1, rejected: [], duplicateBatch: false });
    const again = await importCsv(moderator, 'batch.csv', csv([first]));
    expect(again.duplicateBatch).toBe(true);
    expect(again.batchId).toBe(report.batchId);
    expect(again.accepted).toBe(0);
    expect(again.rejected).toEqual([{ line: 0, reason: expect.stringContaining('already imported') }]);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_import_batches')).rows[0].count).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_audit_actions')).rows[0].count).toBe(1);
    const secondRow = row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-2', overall: '5', responsiveness: '5' });
    const changed = await importCsv(moderator, 'batch-2.csv', csv([secondRow]));
    expect(changed.duplicateBatch).toBe(false);
    expect(changed.accepted).toBe(1);
    expect(changed.rejected).toEqual([]);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_import_batches')).rows[0].count).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(2);
  });

  it('approves every pending review of a batch through the audited moderation path', async () => {
    const rows = candidates.slice(0, 5).map((_, index) =>
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: `rr20-bulk-${index + 1}`, overall: '4', responsiveness: '4' }));
    const report = await importCsv(moderator, 'batch.csv', csv(rows));
    expect(report.accepted).toBe(5);
    expect(await anonymousListing('RR-0004')).toEqual(hidden);
    const result = await approveAllFromBatch(moderator, report.batchId);
    expect(result).toEqual({ approved: 5, skipped: [] });
    expect(await anonymousListing('RR-0004')).toEqual({ ...hidden, count: 5, average: 4, dimensions: { ...nullDims, responsiveness: 4 } });
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions')).rows[0].count).toBe(5);
    const second = await approveAllFromBatch(moderator, report.batchId);
    expect(second).toEqual({ approved: 0, skipped: [] });
    // Reviews outside the batch are untouched; removing batch reviews until the target drops
    // below the threshold suppresses it again on every surface.
    const outside = await submit(candidates[6], recruiter, { rating: 1, dimensions: { responsiveness: 1 } });
    await moderate(moderator, outside, 'approve');
    expect(await anonymousListing('RR-0004')).toEqual({ ...hidden, count: 6, average: 3.5, dimensions: { ...nullDims, responsiveness: 3.5 } });
    const batchReviews = (await pool.query('SELECT id::int FROM rr8_reviews WHERE import_batch_id = $1 ORDER BY id', [report.batchId])).rows.map(row => row.id);
    await moderate(moderator, batchReviews[0], 'remove');
    await moderate(moderator, batchReviews[1], 'remove');
    expect(await anonymousListing('RR-0004')).toEqual(hidden);
  });

  it('skips reviews that can no longer be approved, with the reason, and audits the run', async () => {
    // Two valid rows land pending; one slot is then superseded by a newer submission,
    // exactly like the re-submission path (precedent in reviews.test.ts), so its old
    // pending review can no longer transition. Approving the batch must not silently
    // drop it: it is skipped with the store's reason, reported, and audited.
    const rows = [
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-1', overall: '4', responsiveness: '4' }),
      row({ target_kind: 'recruiter', target: 'RR-0004', contributor: 'rr20-bulk-2', overall: '5', responsiveness: '5' }),
    ];
    const report = await importCsv(moderator, 'batch.csv', csv(rows));
    expect(report.accepted).toBe(2);
    const pending = (await pool.query('SELECT r.id::int, s.id::int AS slot_id FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id WHERE r.import_batch_id = $1 ORDER BY r.id', [report.batchId])).rows;
    expect(pending).toHaveLength(2);
    const replacement = await pool.query(`INSERT INTO rr8_reviews (slot_id, rating, status, import_batch_id)
      VALUES ($1, 2, 'pending', NULL) RETURNING id::int`, [pending[0].slot_id]);
    await pool.query("INSERT INTO rr8_metrics (review_id, dimension, score) VALUES ($1, 'responsiveness', 2)", [replacement.rows[0].id]);
    await pool.query('UPDATE rr8_slots SET current_review_id = $1 WHERE id = $2', [replacement.rows[0].id, pending[0].slot_id]);

    const result = await approveAllFromBatch(moderator, report.batchId);
    expect(result).toEqual({ approved: 1, skipped: [{ reviewId: pending[0].id, reason: 'Invalid transition or not found' }] });
    expect(await anonymousListing('RR-0004')).toEqual(hidden); // one approval is below the threshold
    // The superseded review is still pending, never approved, and the run is audited.
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [pending[0].id])).rows[0].status).toBe('pending');
    const audit = (await pool.query(`SELECT action, subject_type, subject_id::int, notes FROM rr8_audit_actions
      WHERE action = 'bulk_approve' ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(audit).toEqual({
      action: 'bulk_approve', subject_type: 'ImportBatch', subject_id: report.batchId,
      notes: { approved: 1, skipped: [{ reviewId: pending[0].id, reason: 'Invalid transition or not found' }] },
    });
  });
});
