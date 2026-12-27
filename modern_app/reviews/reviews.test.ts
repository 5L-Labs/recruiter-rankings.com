import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { anonymousFirmListing, anonymousListing, edit, eligibleAggregates, moderate, permanentlyDelete, publishedTopTraits, submit, submitFirm, DIMENSIONS, SUBMISSION_LIMIT, type Actor } from './reviews';
import { quarantine, liftQuarantine } from './quarantine';
const testUrl = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test');
let recruiter: number;
let candidates: Actor[];
let moderator: Actor;
const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n } });
const hidden = { slug: 'RR-0001', displayName: 'Synthetic Name' };
// The published aggregate always carries every category on the list, null where suppressed.
const published = (map: Record<string, number> = {}) =>
  Object.fromEntries(DIMENSIONS.map(dimension => [dimension, map[dimension] ?? null])) as Record<string, number | null>;
beforeAll(async () => {
  await dropTestTables(pool);
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  recruiter = await insertRecruiter({ name: 'Synthetic Name', slug: 'RR-0001' });
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT 'rr8-synthetic-' || n, CASE WHEN n = 6 THEN 'moderator' ELSE 'candidate' END, now(), now()
    FROM generate_series(1, 6) n RETURNING id`);
  candidates = users.rows.slice(0, 5).map(row => ({ userId: Number(row.id), role: 'candidate' }));
  moderator = { userId: Number(users.rows[5].id), role: 'moderator' };
});
afterAll(() => pool.end());
describe('RR-8 owned review persistence', () => {
  it('isolates named firms and recruiter aggregates despite colliding target IDs', async () => {
    const firm = await insertCompany('Synthetic Firm');
    expect(firm).toBe(recruiter);
    const firmHidden = { id: firm, displayName: 'Synthetic Firm' };
    expect(await anonymousFirmListing(firm)).toEqual(firmHidden);
    const firmIds: number[] = [];
    let lastRecruiterReview = 0;
    for (let i = 0; i < 5; i++) {
      const recruiterReview = await submit(candidates[i], recruiter, score(1));
      if (i < 4) await moderate(moderator, recruiterReview, 'approve');
      else lastRecruiterReview = recruiterReview;
      const dimensions: Record<string, number> = { responsiveness: 5 };
      if (i < 4) dimensions.role_clarity = 4;
      const id = await submitFirm(candidates[i], firm, { rating: 5, dimensions });
      firmIds.push(id);
      expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [id])).rows[0].status).toBe('pending');
      await expect(submitFirm(candidates[i], firm, score(3))).rejects.toThrow('Duplicate');
      await expect(moderate(candidates[i], id, 'approve')).rejects.toThrow('Forbidden');
      if (i === 4) {
        await moderate(moderator, lastRecruiterReview, 'approve');
        expect(await anonymousFirmListing(firm)).toEqual(firmHidden);
        await edit(candidates[4], lastRecruiterReview, score(1));
      }
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousListing('RR-0001')).toEqual(hidden);
    expect(await anonymousFirmListing(firm)).toEqual({ ...firmHidden, count: 5, average: 5, dimensions: published({ responsiveness: 5 }) });
    await moderate(moderator, lastRecruiterReview, 'approve');
    expect(await anonymousListing('RR-0001')).toEqual({ ...hidden, count: 5, average: 1, dimensions: published({ responsiveness: 1 }) });
    expect(await anonymousFirmListing(firm)).toEqual({ ...firmHidden, count: 5, average: 5, dimensions: published({ responsiveness: 5 }) });
    await expect(edit(candidates[1], firmIds[4], score(2))).rejects.toThrow('forbidden');
    await edit(candidates[4], firmIds[4], { rating: 4, dimensions: { responsiveness: 4, role_clarity: 4 } });
    expect(await anonymousFirmListing(firm)).toEqual(firmHidden);
    await moderate(moderator, firmIds[4], 'approve');
    expect(await anonymousFirmListing(firm)).toEqual({ ...firmHidden, count: 5, average: 4.8, dimensions: published({ responsiveness: 4.8, role_clarity: 4 }) });
    const count = await pool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions WHERE review_id = $1', [firmIds[4]]);
    const missingModerator: Actor = { userId: 999999999, role: 'moderator' };
    await expect(moderate(missingModerator, firmIds[4], 'remove')).rejects.toMatchObject({ code: '23503' });
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [firmIds[4]])).rows[0].status).toBe('approved');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions WHERE review_id = $1', [firmIds[4]])).rows[0]).toEqual(count.rows[0]);
    await moderate(moderator, firmIds[4], 'remove');
    expect(await anonymousFirmListing(firm)).toEqual(firmHidden);
    await expect(edit(candidates[4], firmIds[4], score(2))).rejects.toThrow('forbidden');
    await expect(moderate(moderator, firmIds[4], 'approve')).rejects.toThrow('Invalid transition');
    expect((await pool.query('SELECT decision FROM rr8_moderation_decisions WHERE review_id = $1 ORDER BY id', [firmIds[4]])).rows).toEqual([{ decision: 'approve' }, { decision: 'approve' }, { decision: 'remove' }]);
    expect(await anonymousListing('RR-0001')).toEqual({ ...hidden, count: 5, average: 1, dimensions: published({ responsiveness: 1 }) });
  });

  it('enforces a cross-target rolling submission limit under concurrency and at window edges', async () => {
    const firms: number[] = [];
    for (let i = 0; i < 12; i++) firms.push(await insertCompany(`Firm ${i}`));
    await submit(candidates[0], recruiter, score(3));
    await expect(submit(candidates[0], recruiter, score(3))).rejects.toThrow('Duplicate');
    await expect(submitFirm(candidates[0], 999999999, score(3))).rejects.toMatchObject({ code: '23503' });
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_submissions WHERE contributor_id = $1', [candidates[0].userId])).rows[0].count).toBe(1);
    const results = await Promise.allSettled(firms.slice(0, 10).map(id => submitFirm(candidates[0], id, score(4))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(9);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_submissions WHERE contributor_id = $1', [candidates[0].userId])).rows[0].count).toBe(10);
    await expect(submitFirm(candidates[0], firms[11], score(3))).rejects.toThrow('Submission limit');
    await pool.query(`UPDATE rr8_submissions SET submitted_at = clock_timestamp() - interval '24 hours' + interval '10 seconds'
      WHERE id = (SELECT min(id) FROM rr8_submissions WHERE contributor_id = $1)`, [candidates[0].userId]);
    await expect(submitFirm(candidates[0], firms[11], score(3))).rejects.toThrow('Submission limit');
    await pool.query(`UPDATE rr8_submissions SET submitted_at = clock_timestamp() - interval '24 hours' - interval '1 second'
      WHERE id = (SELECT min(id) FROM rr8_submissions WHERE contributor_id = $1)`, [candidates[0].userId]);
    await submitFirm(candidates[0], firms[11], score(3));
    await expect(submitFirm(candidates[0], firms[10], score(3))).rejects.toThrow('Submission limit');
    await submitFirm(candidates[1], firms[10], score(3));
  });
  it('serializes same-contributor duplicate races: exactly one review, one limit charge', async () => {
    // RR-14's concurrent-duplicate race, ported to the RR-8 store: two submissions
    // from one contributor race for the same slot. The slot's unique constraint
    // decides — ON CONFLICT DO NOTHING admits exactly one insert — and the loser
    // is refused before it is charged anything. This is not what the users-row
    // lock serializes (the race stays decided with that lock removed); the
    // rate-limit race below pins the lock's real job. The recruiter and firm
    // targets race separately — their slots live in the slot table's different
    // target column.
    const recruiterRace = await Promise.allSettled([
      submit(candidates[0], recruiter, score(2)),
      submit(candidates[0], recruiter, score(4)),
    ]);
    expect(recruiterRace.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(recruiterRace.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((recruiterRace.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ message: 'Duplicate' });
    expect((await pool.query('SELECT count(*)::int AS n FROM rr8_slots')).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM rr8_reviews')).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM rr8_submissions WHERE contributor_id = $1',
      [candidates[0].userId])).rows[0].n).toBe(1);

    const firm = await insertCompany('Race Firm');
    const firmRace = await Promise.allSettled([
      submitFirm(candidates[1], firm, score(5)),
      submitFirm(candidates[1], firm, score(3)),
    ]);
    expect(firmRace.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(firmRace.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((firmRace.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ message: 'Duplicate' });
    expect((await pool.query('SELECT count(*)::int AS n FROM rr8_slots WHERE company_id = $1', [firm])).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id WHERE s.company_id = $1',
      [firm])).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM rr8_submissions WHERE contributor_id = $1',
      [candidates[1].userId])).rows[0].n).toBe(1);
  });
  it('serializes the rate-limit charge: one last submission per contributor under concurrency', async () => {
    // The users-row FOR UPDATE lock's real job: make each contributor's
    // rolling-limit check and the charge it admits atomic. A fresh contributor
    // starts one charge below the limit and races two submissions to two
    // DIFFERENT targets — no slot conflict exists to decide anything. Two
    // short transactions rarely overlap on their own (the loser just waits
    // for a pool connection while the winner runs to commit), so a third
    // connection holds a SHARE lock on rr8_slots while both racers run: every
    // submission inserts a slot before it charges, so the first racer parks at
    // its slot insert with the users-row lock still held — nothing can commit —
    // and the second parks with it. Both are visibly parked on locks in
    // pg_stat_activity before the blocker releases them, so the overlap is
    // guaranteed, not lucky. Without the users-row lock both racers read the
    // same count while parked and both charge past the limit once released;
    // with it, the second reads the winner's committed charge and is refused
    // before it creates anything.
    const user = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
      VALUES ('rr8-rate-race', 'candidate', now(), now()) RETURNING id`);
    const racer: Actor = { userId: Number(user.rows[0].id), role: 'candidate' };
    await pool.query('INSERT INTO rr8_submissions (contributor_id) SELECT $1 FROM generate_series(1, $2)',
      [racer.userId, SUBMISSION_LIMIT - 1]);
    const otherTarget = await insertRecruiter({ name: 'Rate Race Other', slug: 'RR-0002' });
    const blocker = new pg.Client({ connectionString: testUrl.toString() });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE rr8_slots IN SHARE MODE');
      const pending = Promise.allSettled([
        submit(racer, recruiter, score(2)),
        submit(racer, otherTarget, score(4)),
      ]);
      // Wait until both racers are parked on locks (one on the blocker's table
      // lock, the other on the winner's users-row lock) — proof the two
      // transactions are genuinely inside each other's window.
      const parked = async () => (await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`)).rows[0].n;
      const deadline = Date.now() + 10_000;
      while (await parked() < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      expect(await parked()).toBe(2);
      await blocker.query('COMMIT');
      const results = await pending;
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)
        .toMatchObject({ message: 'Submission limit' });
      expect((await pool.query('SELECT count(*)::int AS n FROM rr8_submissions WHERE contributor_id = $1',
        [racer.userId])).rows[0].n).toBe(SUBMISSION_LIMIT);
      // The refused submission created nothing: one slot, one review.
      expect((await pool.query('SELECT count(*)::int AS n FROM rr8_slots WHERE contributor_id = $1',
        [racer.userId])).rows[0].n).toBe(1);
      expect((await pool.query('SELECT count(*)::int AS n FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id'
        + ' WHERE s.contributor_id = $1', [racer.userId])).rows[0].n).toBe(1);
    } finally {
      await blocker.end();
    }
  }, 30_000);
  it('records exactly one private decision per successful moderation transition', async () => {
    const id = await submit(candidates[0], recruiter, score(3));
    const decisions = async () => (await pool.query(`SELECT review_id::int, moderator_id::int, decision, decided_at
      FROM rr8_moderation_decisions ORDER BY id`)).rows;
    await expect(moderate(candidates[0], id, 'approve')).rejects.toThrow('Forbidden');
    expect(await decisions()).toEqual([]);
    await moderate(moderator, id, 'approve');
    const approved = await decisions();
    expect(approved).toHaveLength(1);
    expect(approved[0]).toEqual({ review_id: id, moderator_id: moderator.userId, decision: 'approve', decided_at: expect.any(Date) });
    await expect(moderate(moderator, id, 'approve')).rejects.toThrow('Invalid transition');
    await expect(moderate(candidates[0], id, 'remove')).rejects.toThrow('Forbidden');
    expect(await decisions()).toEqual(approved);
    await moderate(moderator, id, 'remove');
    const removed = await decisions();
    expect(removed).toHaveLength(2);
    expect(removed[0]).toEqual(approved[0]);
    expect(removed[1]).toEqual({ review_id: id, moderator_id: moderator.userId, decision: 'remove', decided_at: expect.any(Date) });
    await expect(moderate(moderator, id, 'remove')).rejects.toThrow('Invalid transition');
    await expect(moderate(moderator, id, 'approve')).rejects.toThrow('Invalid transition');
    expect(await decisions()).toEqual(removed);
    expect(await anonymousListing('RR-0001')).toEqual(hidden);
    await permanentlyDelete(moderator, id);
    expect(await decisions()).toEqual(removed);
  });

  it('rolls back the status change if writing the decision fails', async () => {
    const id = await submit(candidates[0], recruiter, score(3));
    const missingModerator: Actor = { userId: 999999999, role: 'moderator' };
    await expect(moderate(missingModerator, id, 'approve')).rejects.toMatchObject({ code: '23503' });
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [id])).rows[0].status).toBe('pending');
    expect((await pool.query('SELECT id FROM rr8_moderation_decisions')).rowCount).toBe(0);
    await moderate(moderator, id, 'approve');
    await expect(moderate(missingModerator, id, 'remove')).rejects.toMatchObject({ code: '23503' });
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [id])).rows[0].status).toBe('approved');
    expect((await pool.query('SELECT decision FROM rr8_moderation_decisions')).rows).toEqual([{ decision: 'approve' }]);
  });

  it('permanently deletes current content without reviving history, including repeated deletion', async () => {
    const ids = [];
    for (const candidate of candidates) {
      const id = await submit(candidate, recruiter, score(3));
      ids.push(id);
      await moderate(moderator, id, 'approve');
    }
    // Represent imported historical data; moderation remains through the callable interface.
    const old = ids[0];
    const slot = await pool.query('SELECT id FROM rr8_slots WHERE current_review_id = $1', [old]);
    const replacement = await pool.query("INSERT INTO rr8_reviews (slot_id, rating, status) VALUES ($1, 5, 'pending') RETURNING id", [slot.rows[0].id]);
    const current = Number(replacement.rows[0].id);
    await pool.query("INSERT INTO rr8_metrics (review_id, dimension, score) VALUES ($1, 'responsiveness', 5)", [current]);
    await pool.query('UPDATE rr8_slots SET current_review_id = $1 WHERE id = $2', [current, slot.rows[0].id]);
    await moderate(moderator, current, 'approve');
    expect(await anonymousListing('RR-0001')).toMatchObject({ count: 5, average: 3.4 });
    await expect(permanentlyDelete(candidates[0], current)).rejects.toThrow('Forbidden');
    await permanentlyDelete(moderator, current);
    await permanentlyDelete(moderator, current);
    expect(await anonymousListing('RR-0001')).toEqual(hidden);
    expect((await pool.query('SELECT id FROM rr8_reviews WHERE id = $1', [current])).rowCount).toBe(0);
    expect((await pool.query('SELECT review_id FROM rr8_metrics WHERE review_id = $1', [current])).rowCount).toBe(0);
    expect((await pool.query('SELECT current_review_id FROM rr8_slots WHERE id = $1', [slot.rows[0].id])).rows[0].current_review_id).toBeNull();
    expect((await pool.query('SELECT id FROM rr8_reviews WHERE id = $1', [old])).rowCount).toBe(1);
    await expect(submit(candidates[0], recruiter, score(5))).rejects.toThrow('Duplicate');
  });
  it('suppresses sparse dimensions and restores them at five distinct eligible contributors', async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const dimensions: Record<string, number> = { responsiveness: i + 1 };
      if (i < 4) dimensions.role_clarity = i + 1;
      const id = await submit(candidates[i], recruiter, { rating: i + 1, dimensions });
      ids.push(id);
      if (i === 3) expect(await anonymousListing('RR-0001')).toEqual(hidden);
      await moderate(moderator, id, 'approve');
      if (i === 3) expect(await anonymousListing('RR-0001')).toEqual(hidden);
    }
    // Below-threshold dimensions publish as null, never as missing keys: every public
    // surface renders all eight categories, "not enough reviews yet" where suppressed.
    expect(await anonymousListing('RR-0001')).toEqual({ ...hidden, count: 5, average: 3, dimensions: published({ responsiveness: 3 }) });
    await expect(edit(candidates[1], ids[4], score(4))).rejects.toThrow('forbidden');
    await edit(candidates[4], ids[4], { rating: 5, dimensions: { responsiveness: 5, role_clarity: 5 } });
    expect(await anonymousListing('RR-0001')).toEqual(hidden);
    await moderate(moderator, ids[4], 'approve');
    expect(await anonymousListing('RR-0001')).toEqual({ ...hidden, count: 5, average: 3, dimensions: published({ responsiveness: 3, role_clarity: 3 }) });
    await moderate(moderator, ids[4], 'remove');
    expect(await anonymousListing('RR-0001')).toEqual(hidden);
  });
  it('publishes only the strongest category that clears the five-distinct threshold (RR-28)', async () => {
    // Five contributors rate responsiveness 3 and expectation management 4; only four
    // rate role clarity — and they rate it a perfect 5. The top trait may not borrow
    // the suppressed 5, so the strongest publishable category is expectation management.
    for (let i = 0; i < 5; i++) {
      const dimensions: Record<string, number> = { responsiveness: 3, expectation_management: 4 };
      if (i < 4) dimensions.role_clarity = 5;
      const id = await submit(candidates[i], recruiter, { rating: 4, dimensions });
      await moderate(moderator, id, 'approve');
    }
    const traits = await publishedTopTraits();
    expect(traits.get(recruiter)).toEqual({ dimension: 'expectation_management', average: 4 });
    expect(traits.size).toBe(1);
  });
  it('breaks exact trait ties toward the earlier category, deterministically (RR-28)', async () => {
    for (let i = 0; i < 5; i++) {
      const id = await submit(candidates[i], recruiter, { rating: 4, dimensions: { responsiveness: 4, expectation_management: 4 } });
      await moderate(moderator, id, 'approve');
    }
    const traits = await publishedTopTraits();
    expect(traits.get(recruiter)).toEqual({ dimension: 'expectation_management', average: 4 });
  });
  it('drops a top trait once quarantine pushes its contributor count below threshold (RR-28)', async () => {
    for (let i = 0; i < 5; i++) {
      const id = await submit(candidates[i], recruiter, { rating: 4, dimensions: { responsiveness: 4 } });
      await moderate(moderator, id, 'approve');
    }
    expect((await publishedTopTraits()).get(recruiter)).toEqual({ dimension: 'responsiveness', average: 4 });
    await quarantine(moderator, candidates[0].userId, 'synthetic rr-28 trait check');
    expect((await publishedTopTraits()).has(recruiter)).toBe(false);
  });
  it('stops counting a removed review toward the top trait (RR-28)', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await submit(candidates[i], recruiter, { rating: 4, dimensions: { responsiveness: 4 } }));
      await moderate(moderator, ids[i], 'approve');
    }
    expect((await publishedTopTraits()).get(recruiter)).toEqual({ dimension: 'responsiveness', average: 4 });
    // Removing one review drops its contributor below the five-distinct threshold.
    await moderate(moderator, ids[0], 'remove');
    expect((await publishedTopTraits()).has(recruiter)).toBe(false);
  });
  it('stops counting a superseded edit toward the top trait until it is approved again (RR-28)', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await submit(candidates[i], recruiter, { rating: 4, dimensions: { responsiveness: 4 } }));
      await moderate(moderator, ids[i], 'approve');
    }
    expect((await publishedTopTraits()).get(recruiter)).toEqual({ dimension: 'responsiveness', average: 4 });
    // An edit demotes the slot back to pending, so the contributor no longer counts.
    await edit(candidates[0], ids[0], { rating: 3, dimensions: { responsiveness: 3 } });
    expect((await publishedTopTraits()).has(recruiter)).toBe(false);
    await moderate(moderator, ids[0], 'approve');
    expect((await publishedTopTraits()).get(recruiter)).toEqual({ dimension: 'responsiveness', average: 3.8 });
  });
  it('rejects a rating for a category not on the list', async () => {
    // RR-26: the list (reviews/categories.json) is the single source of truth — the store
    // accepts nothing outside it: not a new snake_case name, not a retired legacy one.
    await expect(submit(candidates[0], recruiter, { rating: 4, dimensions: { mystery_dimension: 5 } }))
      .rejects.toThrow('Invalid rating');
    await expect(submit(candidates[0], recruiter, { rating: 4, dimensions: { fairness_inclusivity: 5 } }))
      .rejects.toThrow('Invalid rating');
    await expect(submit(candidates[0], recruiter, { rating: 4, dimensions: { responsiveness: 5, timeline_management: 4 } }))
      .rejects.toThrow('Invalid rating');
  });
  it('never publishes a stored dimension outside the list, even at threshold', async () => {
    // Legacy rows may still carry retired names (they stay in the database), but the
    // public aggregate carries exactly the categories on the list.
    for (let i = 0; i < 5; i++) {
      const id = await submit(candidates[i], recruiter, { rating: 4, dimensions: { responsiveness: 4 } });
      await moderate(moderator, id, 'approve');
      await pool.query("INSERT INTO rr8_metrics (review_id, dimension, score) VALUES ($1, 'feedback_quality', 5)", [id]);
    }
    expect(await anonymousListing('RR-0001')).toEqual({ ...hidden, count: 5, average: 4, dimensions: published({ responsiveness: 4 }) });
    // The top-trait chip draws from the same rule: a retired name may not become a
    // trait even when it averages higher, because it has no display label (RR-28).
    expect((await publishedTopTraits()).get(recruiter)).toEqual({ dimension: 'responsiveness', average: 4 });
  });
  it('writes an audit tombstone for a permanent delete, once, so restore replay can repeat it (RR-11)', async () => {
    const id = await submit(candidates[0], recruiter, score(3));
    await moderate(moderator, id, 'approve');
    await permanentlyDelete(moderator, id);
    const tombstone = await pool.query(
      'SELECT action, actor_id::int, subject_type, subject_id::int, notes FROM rr8_audit_actions');
    expect(tombstone.rows).toEqual([{
      action: 'permanent_delete', actor_id: moderator.userId, subject_type: 'Review', subject_id: id,
      notes: { slot_id: expect.any(Number), contributor_id: candidates[0].userId },
    }]);
    await permanentlyDelete(moderator, id); // already gone: no second tombstone
    expect((await pool.query('SELECT id::int FROM rr8_audit_actions')).rowCount).toBe(1);
  });
  it.each(['remove', 'delete'] as const)('serializes a concurrent edit and %s', async (action) => {
    const id = await submit(candidates[0], recruiter, score(3));
    await moderate(moderator, id, 'approve');
    const [edited, removed] = await Promise.allSettled([
      edit(candidates[0], id, score(4)),
      action === 'remove' ? moderate(moderator, id, 'remove') : permanentlyDelete(moderator, id),
    ]);
    expect(removed.status).toBe('fulfilled');
    if (edited.status === 'rejected') expect(edited.reason.message).toMatch(/not found or forbidden/i);
    const review = await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [id]);
    if (action === 'remove') expect(review.rows[0].status).toBe('removed');
    else expect(review.rowCount).toBe(0);
    expect(await anonymousListing('RR-0001')).toEqual(hidden);
    await expect(edit(candidates[0], id, score(5))).rejects.toThrow('forbidden');
  });

  it.each([
    ['recruiter', 'edit'], ['recruiter', 'remove'], ['firm', 'edit'], ['firm', 'remove'],
  ] as const)('keeps %s removal terminal with %s queued first', async (kind, first) => {
    const id = kind === 'firm'
      ? await submitFirm(candidates[0], await insertCompany('Concurrent Firm'), score(3))
      : await submit(candidates[0], recruiter, score(3));
    await moderate(moderator, id, 'approve');
    const blocker = await pool.connect();
    const waitForBlocked = async (count: number) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const result = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FOR UPDATE OF s%'`);
        if (result.rows[0].count >= count) return;
        await blocker.query('SELECT pg_sleep(0.01)');
      }
      throw new Error(`Expected ${count} waiting review operations`);
    };
    let editResult: Promise<PromiseSettledResult<void>> | undefined;
    let removeResult: Promise<PromiseSettledResult<void>> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM rr8_slots WHERE current_review_id = $1 FOR UPDATE', [id]);
      const runEdit = () => edit(candidates[0], id, score(4)).then(() => ({ status: 'fulfilled' as const, value: undefined }), reason => ({ status: 'rejected' as const, reason }));
      const runRemove = () => moderate(moderator, id, 'remove').then(() => ({ status: 'fulfilled' as const, value: undefined }), reason => ({ status: 'rejected' as const, reason }));
      if (first === 'edit') editResult = runEdit();
      else removeResult = runRemove();
      await waitForBlocked(1);
      if (first === 'edit') removeResult = runRemove();
      else editResult = runEdit();
      await waitForBlocked(2);
      await blocker.query('COMMIT');
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const edited = await editResult;
    const removed = await removeResult;
    expect(removed?.status).toBe('fulfilled');
    expect(edited?.status).toBe(first === 'edit' ? 'fulfilled' : 'rejected');
    if (edited?.status === 'rejected') expect(edited.reason.message).toMatch(/not found or forbidden/i);
    expect((await pool.query('SELECT status, rating FROM rr8_reviews WHERE id = $1', [id])).rows[0]).toEqual({ status: 'removed', rating: first === 'edit' ? 4 : 3 });
    await expect(moderate(moderator, id, 'approve')).rejects.toThrow('Invalid transition');
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [id])).rows[0].status).toBe('removed');
  });
});

describe("RR-10 firm aggregates roll up the firm's recruiters", () => {
  it('counts distinct contributors, not rows: a few people reviewing several recruiters never publishes a firm', async () => {
    const firm = await insertCompany('Rollup Firm');
    const team: number[] = [];
    for (let i = 0; i < 3; i++) team.push(await insertRecruiter({ name: `Rollup Recruiter ${i}`, slug: `ROLLUP-${i}`, companyId: firm }));
    // Two contributors, six approved reviews across the firm's recruiters: the row count
    // passes five, the distinct people do not, so the firm stays hidden.
    for (const candidate of candidates.slice(0, 2))
      for (const member of team) {
        const id = await submit(candidate, member, { rating: 5, dimensions: { responsiveness: 5, role_clarity: 5 } });
        await moderate(moderator, id, 'approve');
      }
    expect(await anonymousFirmListing(firm)).toEqual({ id: firm, displayName: 'Rollup Firm' });
    // A fifth distinct contributor reviewing one recruiter publishes that recruiter — and
    // only that recruiter's reviews reach the firm, while its hidden siblings stay out.
    // Each dimension still needs five distinct contributors of its own.
    for (let i = 2; i < 5; i++) {
      const id = await submit(candidates[i], team[0], { rating: 5, dimensions: { responsiveness: 5 } });
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousFirmListing(firm)).toEqual({
      id: firm, displayName: 'Rollup Firm', count: 5, average: 5,
      dimensions: published({ responsiveness: 5 }),
    });
    // The audit invariant: the firm publishes exactly the published recruiter's numbers,
    // so subtracting it from the rollup leaves zero residual — the hidden siblings, two
    // contributors each, cannot be recovered from any public surface.
    expect(await anonymousListing('ROLLUP-0')).toEqual({
      slug: 'ROLLUP-0', displayName: 'Rollup Recruiter 0', count: 5, average: 5,
      dimensions: published({ responsiveness: 5 }),
    });
    expect(await anonymousListing('ROLLUP-1')).toEqual({ slug: 'ROLLUP-1', displayName: 'Rollup Recruiter 1' });
    // RR-19: quarantining one contributor pulls the published recruiter back under the
    // threshold — and the firm with it — and blocks their new submissions; lifting does
    // not republish (reviews stay pending).
    await quarantine(moderator, candidates[0].userId, 'synthetic test quarantine');
    expect(await anonymousFirmListing(firm)).toEqual({ id: firm, displayName: 'Rollup Firm' });
    await expect(submit(candidates[0], team[0], score(5))).rejects.toThrow('Quarantined');
    await liftQuarantine(moderator, candidates[0].userId);
    expect(await anonymousFirmListing(firm)).toEqual({ id: firm, displayName: 'Rollup Firm' });
    const demoted = (await pool.query(`SELECT r.id::int AS id FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id
      WHERE s.contributor_id = $1 AND r.status = 'pending' ORDER BY r.id`, [candidates[0].userId])).rows;
    for (const row of demoted) await moderate(moderator, row.id, 'approve');
    expect(await anonymousFirmListing(firm)).toEqual({
      id: firm, displayName: 'Rollup Firm', count: 5, average: 5,
      dimensions: published({ responsiveness: 5 }),
    });
  });

  it("combines direct firm reviews with the recruiter rollup and leaves other recruiters' reviews out", async () => {
    const firm = await insertCompany('Combined Firm');
    const r1 = await insertRecruiter({ name: 'Combined One', slug: 'COMBINED-1', companyId: firm });
    const r2 = await insertRecruiter({ name: 'Combined Two', slug: 'COMBINED-2', companyId: firm });
    // Four contributors review r1: below the threshold, so nothing publishes yet.
    for (let i = 0; i < 4; i++) {
      const id = await submit(candidates[i], r1, { rating: 4, dimensions: { responsiveness: 4 } });
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousFirmListing(firm)).toEqual({ id: firm, displayName: 'Combined Firm' });
    // The fifth contributor's review publishes r1 — and the same five review the firm
    // directly, so the direct group qualifies to publish on its own too.
    const fifth = await submit(candidates[4], r1, { rating: 4, dimensions: { responsiveness: 4 } });
    await moderate(moderator, fifth, 'approve');
    for (const candidate of candidates) {
      const id = await submitFirm(candidate, firm, { rating: 5, dimensions: { responsiveness: 5 } });
      await moderate(moderator, id, 'approve');
    }
    // Two contributors review r2: below the threshold, so r2 stays out of the rollup —
    // were it rolled in, its two 1-star rows would drag the firm average toward scores
    // that publish nowhere.
    for (const candidate of candidates.slice(0, 2)) {
      const id = await submit(candidate, r2, { rating: 1, dimensions: { responsiveness: 1 } });
      await moderate(moderator, id, 'approve');
    }
    // The same five people reviewed r1 and the firm directly: the firm counts five
    // distinct contributors, not the ten rows behind its average (RR-29 owner decision).
    expect(await anonymousFirmListing(firm)).toEqual({
      id: firm, displayName: 'Combined Firm', count: 5, average: 4.5,
      dimensions: published({ responsiveness: 4.5 }),
    });
    expect(await anonymousListing('COMBINED-1')).toEqual({
      slug: 'COMBINED-1', displayName: 'Combined One', count: 5, average: 4,
      dimensions: published({ responsiveness: 4 }),
    });
    expect(await anonymousListing('COMBINED-2')).toEqual({ slug: 'COMBINED-2', displayName: 'Combined Two' });
    // The same people's reviews of an unrelated independent recruiter stay out of the rollup.
    for (const candidate of candidates) {
      const id = await submit(candidate, recruiter, score(4));
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousFirmListing(firm)).toEqual({
      id: firm, displayName: 'Combined Firm', count: 5, average: 4.5,
      dimensions: published({ responsiveness: 4.5 }),
    });
    // The directory's source counts the same distinct people, not the same rows.
    expect((await eligibleAggregates()).find(aggregate => aggregate.kind === 'firm' && aggregate.id === firm))
      .toEqual({ kind: 'firm', id: firm, count: 5, average: 4.5 });
    expect(await anonymousListing('RR-0001')).toEqual({ ...hidden, count: 5, average: 4, dimensions: published({ responsiveness: 4 }) });
  });

  it('never lets a below-threshold sibling leak through the firm rollup (audit probe)', async () => {
    const firm = await insertCompany('Subtraction Firm');
    const bob = await insertRecruiter({ name: 'Published Bob', slug: 'PUBLISHED-BOB', companyId: firm });
    const alice = await insertRecruiter({ name: 'Hidden Alice', slug: 'HIDDEN-ALICE', companyId: firm });
    // Bob publishes: five distinct contributors, all rating 5.
    for (const candidate of candidates) {
      const id = await submit(candidate, bob, { rating: 5, dimensions: { responsiveness: 5 } });
      await moderate(moderator, id, 'approve');
    }
    const firmBefore = await anonymousFirmListing(firm);
    // Alice stays below the threshold: four contributors rating 1, 2, 1, 1 — the exact
    // probe the audit used, whose average (1.25) the old rollup recovered by subtraction.
    for (const [index, rating] of [1, 2, 1, 1].entries()) {
      const id = await submit(candidates[index], alice, { rating, dimensions: { responsiveness: rating } });
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousListing('HIDDEN-ALICE')).toEqual({ slug: 'HIDDEN-ALICE', displayName: 'Hidden Alice' });
    // The firm's public surface did not move: it shows exactly the published component,
    // so subtracting Bob leaves zero residual and Alice's scores stay unrecoverable.
    expect(await anonymousFirmListing(firm)).toEqual(firmBefore);
    expect(firmBefore).toEqual({
      id: firm, displayName: 'Subtraction Firm', count: 5, average: 5,
      dimensions: published({ responsiveness: 5 }),
    });
    // The directory's source agrees: the firm row is Bob's published numbers, not the
    // old count 9 / average 3.33, and Alice has no aggregate row at all.
    const aggregates = await eligibleAggregates();
    expect(aggregates.find(aggregate => aggregate.kind === 'firm' && aggregate.id === firm))
      .toEqual({ kind: 'firm', id: firm, count: 5, average: 5 });
    expect(aggregates.find(aggregate => aggregate.kind === 'recruiter' && aggregate.id === alice)).toBeUndefined();
  });

  it('never lets a hidden dimension cell leak through the firm cell (audit probe)', async () => {
    const firm = await insertCompany('Cell Leak Firm');
    const bob = await insertRecruiter({ name: 'Cell Bob', slug: 'CELL-BOB', companyId: firm });
    const carol = await insertRecruiter({ name: 'Cell Carol', slug: 'CELL-CAROL', companyId: firm });
    // Bob publishes overall — five contributors, all rating 5 — but only two of them
    // score role_clarity, both 1, so that cell stays hidden on his own profile. The
    // other three score responsiveness only, which also stays below the cell bar.
    for (const [index, candidate] of candidates.entries()) {
      const id = await submit(candidate, bob,
        index < 2 ? { rating: 5, dimensions: { role_clarity: 1 } } : { rating: 5, dimensions: { responsiveness: 5 } });
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousListing('CELL-BOB')).toEqual({
      slug: 'CELL-BOB', displayName: 'Cell Bob', count: 5, average: 5, dimensions: published(),
    });
    // The firm's cells show nothing yet: Bob's are hidden, and the old code would
    // have averaged his two role_clarity scores into the firm cell once a published
    // sibling arrived.
    expect(await anonymousFirmListing(firm)).toEqual({
      id: firm, displayName: 'Cell Leak Firm', count: 5, average: 5, dimensions: published(),
    });
    // Carol publishes the same dimension on her own: five contributors, all scoring
    // role_clarity 5. Her profile cell — and only hers — may feed the firm's.
    for (const candidate of candidates) {
      const id = await submit(candidate, carol, { rating: 5, dimensions: { role_clarity: 5 } });
      await moderate(moderator, id, 'approve');
    }
    expect(await anonymousListing('CELL-CAROL')).toEqual({
      slug: 'CELL-CAROL', displayName: 'Cell Carol', count: 5, average: 5,
      dimensions: published({ role_clarity: 5 }),
    });
    // The firm's role_clarity cell equals the published sibling's cell — 5, not the
    // 3.857 the old cell showed by averaging in Bob's hidden one, which integer
    // arithmetic would have recovered as exactly 1.0. Responsiveness stays null:
    // its only cell, Bob's, is hidden, so there is nothing published to roll up.
    // The same five people stand behind both published recruiters: the firm counts
    // them once (RR-29 owner decision), not as the ten rows its average draws on.
    expect(await anonymousFirmListing(firm)).toEqual({
      id: firm, displayName: 'Cell Leak Firm', count: 5, average: 5,
      dimensions: published({ role_clarity: 5 }),
    });
  });
});
