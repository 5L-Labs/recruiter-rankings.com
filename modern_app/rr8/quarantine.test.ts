import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { anonymousListing, eligibleAggregates, moderate, submit, submitFirm, type Actor } from './reviews';
import { liftQuarantine, quarantine } from './quarantine';
let recruiter: number;
let firm: number;
let candidates: Actor[];
let moderator: Actor;
const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n } });
const hidden = { slug: 'RR-0003', displayName: 'Synthetic Name' };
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
  recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0003' });
  firm = await insertCompany('Synthetic Firm');
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT 'rr20-quarantine-' || n, CASE WHEN n = 7 THEN 'moderator' ELSE 'candidate' END, now(), now()
    FROM generate_series(1, 7) n RETURNING id, role`);
  candidates = users.rows.filter(row => row.role === 'candidate').map(row => ({ userId: Number(row.id), role: 'candidate' }));
  moderator = { userId: Number(users.rows[6].id), role: 'moderator' };
});
afterAll(() => pool.end());

describe('RR-19 quarantine', () => {
  it('denies the action for anyone but a moderator, and demands a reason', async () => {
    const id = await submit(candidates[0], recruiter, score(4));
    await moderate(moderator, id, 'approve');
    await expect(quarantine(candidates[1], candidates[0].userId, 'sock puppet')).rejects.toThrow('Forbidden');
    await expect(quarantine(moderator, candidates[0].userId, '   ')).rejects.toThrow('Reason required');
    await expect(quarantine(moderator, 999999999, 'reason')).rejects.toThrow('Not found');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_quarantines')).rows[0].count).toBe(0);
    expect(await anonymousListing('RR-0003')).toEqual(hidden);
    await expect(liftQuarantine(candidates[1], candidates[0].userId)).rejects.toThrow('Forbidden');
    await expect(liftQuarantine(moderator, candidates[0].userId)).rejects.toThrow('Not quarantined');
  });

  it('demotes approved reviews to pending, blocks new submissions, and audit-logs the decision', async () => {
    for (const candidate of candidates.slice(0, 5)) {
      const id = await submit(candidate, recruiter, score(4));
      await moderate(moderator, id, 'approve');
      const firmId = await submitFirm(candidate, firm, score(5));
      await moderate(moderator, firmId, 'approve');
    }
    expect(await anonymousListing('RR-0003')).toEqual({ ...hidden, count: 5, average: 4, dimensions: { ...nullDims, responsiveness: 4 } });
    const reviewIds = (await pool.query('SELECT r.id FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id WHERE s.contributor_id = $1 ORDER BY r.id', [candidates[0].userId])).rows.map(row => Number(row.id));
    expect(reviewIds).toHaveLength(2);
    await quarantine(moderator, candidates[0].userId, 'reviews look coordinated');
    // Both approved reviews of the quarantined account become pending; the store keeps them.
    const statuses = (await pool.query('SELECT status FROM rr8_reviews WHERE id = ANY($1::bigint[]) ORDER BY id', [reviewIds])).rows.map(row => row.status);
    expect(statuses).toEqual(['pending', 'pending']);
    expect(await anonymousListing('RR-0003')).toEqual(hidden);
    expect(await eligibleAggregates()).toEqual([]);
    await expect(submit(candidates[0], recruiter, score(1))).rejects.toThrow('Quarantined');
    const audit = await pool.query(`SELECT action, actor_id::int, subject_type, subject_id::int, notes FROM rr8_audit_actions ORDER BY id`);
    expect(audit.rows).toEqual([{ action: 'quarantine', actor_id: moderator.userId, subject_type: 'User', subject_id: candidates[0].userId,
      notes: { reason: 'reviews look coordinated', demoted: 2 } }]);
    // A second quarantine of the same account is refused: one active quarantine per user.
    await expect(quarantine(moderator, candidates[0].userId, 'again')).rejects.toThrow('Already quarantined');
    await expect(liftQuarantine(moderator, candidates[1].userId)).rejects.toThrow('Not quarantined');
  });

  it('is reversible, but lifting restores only what a moderator then approves', async () => {
    for (const candidate of candidates.slice(0, 5)) {
      const id = await submit(candidate, recruiter, score(4));
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousListing('RR-0003')).toEqual({ ...hidden, count: 5, average: 4, dimensions: { ...nullDims, responsiveness: 4 } });
    await quarantine(moderator, candidates[0].userId, 'spam wave');
    expect(await anonymousListing('RR-0003')).toEqual(hidden);
    await expect(submitFirm(candidates[0], firm, score(3))).rejects.toThrow('Quarantined');
    await liftQuarantine(moderator, candidates[0].userId);
    // Submissions work again, but the demoted reviews stay pending, so the target stays suppressed.
    await expect(submitFirm(candidates[0], firm, score(3))).resolves.toBeGreaterThan(0);
    expect(await anonymousListing('RR-0003')).toEqual(hidden);
    expect((await pool.query('SELECT lifted_at IS NOT NULL AS lifted FROM rr8_quarantines WHERE user_id = $1', [candidates[0].userId])).rows[0].lifted).toBe(true);
    const restored = (await pool.query(`SELECT r.id::int FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id
      WHERE s.contributor_id = $1 AND s.recruiter_id = $2`, [candidates[0].userId, recruiter])).rows[0].id;
    await moderate(moderator, restored, 'approve');
    expect(await anonymousListing('RR-0003')).toEqual({ ...hidden, count: 5, average: 4, dimensions: { ...nullDims, responsiveness: 4 } });
    const history = await pool.query('SELECT user_id::int, reason, quarantined_by::int, lifted_at, lifted_by::int FROM rr8_quarantines ORDER BY id');
    expect(history.rows).toHaveLength(1);
    expect(history.rows[0]).toMatchObject({ user_id: candidates[0].userId, reason: 'spam wave', quarantined_by: moderator.userId, lifted_by: moderator.userId });
    expect(history.rows[0].lifted_at).toBeInstanceOf(Date);
    const audit = await pool.query('SELECT action FROM rr8_audit_actions ORDER BY id');
    expect(audit.rows).toEqual([{ action: 'quarantine' }, { action: 'quarantine_lift' }]);
  });

  it('leaves pending and removed reviews untouched while demoting only approved ones', async () => {
    const approved = await submit(candidates[0], recruiter, score(4));
    await moderate(moderator, approved, 'approve');
    const pending = await submit(candidates[1], recruiter, score(2));
    const removed = await submit(candidates[2], recruiter, score(1));
    await moderate(moderator, removed, 'remove');
    await quarantine(moderator, candidates[0].userId, 'single bad actor');
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [pending])).rows[0].status).toBe('pending');
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [removed])).rows[0].status).toBe('removed');
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [approved])).rows[0].status).toBe('pending');
  });
});
