import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { moderate, submit, type Actor, OUTCOMES } from '../reviews/reviews';
import { quarantine } from '../reviews/quarantine';
import { COLUMNS, importCsv, approveAllFromBatch } from '../reviews/bulk';
import { registerDemoUser } from './session';
import { registerRecruiterListing, decideClaim } from './claims';
import { directoryEntries, publicRecruiterProfile } from './listings';
import { dashboardCounts, pendingReviews, publishedReviews, quarantineHistory, recentActions, batchReport } from './moderation';
import type { SessionUser } from './session';

// The RR-20 regression: registration, submission, moderation, bulk import and quarantine
// all flow through the one rr8 store, and the public surfaces only ever show the
// thresholded aggregate. Every step below is also what the demo video walks through.

beforeAll(async () => {
  await dropTestTables(pool, { demo: true, rr9: true });
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
  process.env.RR20_DEMO_AUTH = 'enabled';
  process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
});
afterAll(() => pool.end());

const session = (userId: number, role: string): SessionUser => ({ userId, role, displayName: `user ${userId}` });
const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n } });

async function recruiterIdFromSlug(slug: string) {
  const { rows } = await pool.query('SELECT id::int AS id FROM recruiters WHERE public_slug = $1', [slug]);
  return Number(rows[0].id);
}

async function createContributors(prefix: string, count: number): Promise<Actor[]> {
  const { rows } = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT $1 || n, 'candidate', now(), now() FROM generate_series(1, $2) n RETURNING id`, [prefix, count]);
  return rows.map(row => ({ userId: Number(row.id), role: 'candidate' as const }));
}

// RR-22: the owner moderator is seeded through SQL, never registered — public sign-up
// offers reviewer/recruiter only, and the database role alone is not authorization.
async function seedOwnerModerator(): Promise<number> {
  const { rows } = await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
    VALUES ('rr20-owner-moderator', 'rr20-owner-moderator', 'moderator', now(), now()) RETURNING id::int AS id`);
  const id = rows[0].id;
  await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, $2)', [id, 'Sam Moderator']);
  await pool.query('INSERT INTO rr20_demo_owner_moderator (user_id) VALUES ($1)', [id]);
  return id;
}

describe('RR-20 end-to-end synthetic workflow', () => {
  it('walks registration, review, moderation, bulk import and quarantine through one store', async () => {
    await resetDb();

    // (1) A new recruiter registers; sign-in alone is not ownership.
    const recruiterUserId = await registerDemoUser('Alex Rivera', 'recruiter', '198.51.100.7');
    const moderatorUserId = await seedOwnerModerator();
    const reviewerUserId = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const { slug, claimId } = await registerRecruiterListing({
      user: session(recruiterUserId, 'recruiter'),
      name: 'Alex Rivera', region: 'US', linkedinUrl: 'https://www.linkedin.com/in/alex-rivera-demo/',
    });
    expect(slug).toMatch(/^[0-9a-f]{8}$/);
    let entry = (await directoryEntries()).entries.find(candidate => candidate.key === slug);
    expect(entry).toMatchObject({ kind: 'recruiter', name: 'Alex Rivera', subtitle: 'Independent recruiter', verified: false });
    expect(entry).not.toHaveProperty('average');
    const recruiterId = await recruiterIdFromSlug(slug);

    // A moderator verifies ownership; the listing is still unrated.
    await decideClaim(session(moderatorUserId, 'moderator'), claimId, 'approve');
    entry = (await directoryEntries()).entries.find(candidate => candidate.key === slug);
    expect(entry?.verified).toBe(true);
    expect(await publicRecruiterProfile(slug)).toMatchObject({ slug, displayName: 'Alex Rivera', meta: { verified: true, region: 'US' } });
    expect(await publicRecruiterProfile(slug)).not.toHaveProperty('count');

    // (3) Four converted-style contributors submit; the fifth threshold slot is open.
    const setupContributors = await createContributors('rr20-flow-', 4);
    const moderator: Actor = { userId: moderatorUserId, role: 'moderator' };
    for (const contributor of setupContributors) {
      const id = await submit(contributor, recruiterId, score(4));
      await moderate(moderator, id, 'approve');
    }
    expect(await publicRecruiterProfile(slug)).not.toHaveProperty('count');

    // The new reviewer submits; the review is pending, so the public aggregate stays hidden.
    const reviewer: Actor = { userId: reviewerUserId, role: 'candidate' };
    const reviewId = await submit(reviewer, recruiterId,
      { rating: 5, dimensions: { responsiveness: 5 }, occurredAt: '2026-11-15', outcome: 'hired', wouldRecommend: true });
    expect(await publicRecruiterProfile(slug)).not.toHaveProperty('count');
    await moderate(moderator, reviewId, 'approve');

    // (4) Five distinct approved contributors: the aggregate publishes everywhere.
    expect(await publicRecruiterProfile(slug)).toMatchObject({ count: 5, average: 4.2, dimensions: { responsiveness: 4.2 } });
    expect((await directoryEntries()).entries.find(candidate => candidate.key === slug)).toMatchObject({ average: 4.2, count: 5 });

    // (6) Quarantining the reviewer removes their review from aggregates and blocks new submissions.
    await quarantine(moderator, reviewerUserId, 'reviews look coordinated');
    expect(await publicRecruiterProfile(slug)).not.toHaveProperty('count');
    // The directory shares one memoized aggregate pass, so the pin that matters:
    // the quarantined review drops out of the cached surface on the next read,
    // not a minute later.
    expect((await directoryEntries()).entries.find(candidate => candidate.key === slug)).not.toHaveProperty('average');
    await expect(submit(reviewer, recruiterId, score(1))).rejects.toThrow('Quarantined');
    expect(await dashboardCounts()).toEqual({ pendingReviews: 1, submissions24h: 5, claimsBacklog: 0, activeQuarantines: 1, hiddenReplies: 0 });
    const queue = await pendingReviews();
    expect(queue).toEqual([expect.objectContaining({
      id: reviewId, contributorName: 'Jordan Reviewer', targetKind: 'recruiter', targetName: 'Alex Rivera', targetKey: slug,
      rating: 5, occurredAt: '2026-11-15', outcome: 'hired', wouldRecommend: true, dimensions: { responsiveness: 5 }, importBatchId: null,
    })]);
    expect(await quarantineHistory()).toEqual([expect.objectContaining({
      userId: reviewerUserId, userName: 'Jordan Reviewer', reason: 'reviews look coordinated',
      quarantinedBy: 'Sam Moderator', liftedAt: null, liftedBy: null,
    })]);

    // (5) A moderator bulk-imports synthetic reviews; accepted rows land pending, rejects are reported.
    await createContributors('rr20-bulk-', 3);
    const row = (reference: string, outcome: string, responsiveness: string, overall = '4') =>
      ['recruiter', slug, reference, overall, '2026-10-01', outcome, 'true', '', '', '', responsiveness, ''].join(',');
    const csv = [
      COLUMNS.join(','),
      row('rr20-bulk-1', 'hired', '4'),
      row('rr20-bulk-2', 'hired', '5'),
      row('rr20-bulk-1', 'maybe', '4'),
      row('rr20-bulk-3', 'ghosted', '3'),
      row('rr20-bulk-unknown', 'hired', '4'),
      '',
    ].join('\n');
    const report = await importCsv(moderator, 'sample-bulk.csv', csv);
    expect(report.duplicateBatch).toBe(false);
    expect(report.accepted).toBe(3);
    expect(report.rejected).toEqual([
      { line: 4, reason: 'invalid outcome' },
      { line: 6, reason: 'unknown contributor' },
    ]);
    expect(await publicRecruiterProfile(slug)).not.toHaveProperty('count');
    // The rejected-rows report persists with the batch for the post-import screen.
    const persisted = await batchReport(report.batchId);
    expect(persisted.batch).toMatchObject({ batchId: report.batchId, filename: 'sample-bulk.csv', acceptedCount: 3, rejectedCount: 2 });
    expect(persisted.rejectedRows).toEqual(report.rejected);
    expect(persisted.pendingFromBatch).toBe(3);
    expect((await pendingReviews()).filter(review => review.importBatchId === report.batchId)).toHaveLength(3);

    // Approving the batch publishes the aggregate again — quarantine still holds Jordan out.
    expect(await approveAllFromBatch(moderator, report.batchId)).toEqual({ approved: 3, skipped: [] });
    expect(await publicRecruiterProfile(slug)).toMatchObject({ count: 7, average: 4, dimensions: { responsiveness: 4 } });
    // Bulk approval inherits the same invalidation (it moderates row by row through
    // the store), so the cached directory republishes on the next read too.
    expect((await directoryEntries()).entries.find(candidate => candidate.key === slug)).toMatchObject({ average: 4, count: 7 });
    // The approval outcome (with skip reasons) persists with the batch like the import report.
    const afterApproval = await batchReport(report.batchId);
    expect(afterApproval.lastApproval).toEqual({ approved: 3, skipped: [] });
    // The published-reviews queue feeds removals: take one down and the public aggregate drops.
    const published = await publishedReviews();
    expect(published).toHaveLength(7);
    expect(published.slice(0, 3).map(review => review.importBatchId)).toEqual([report.batchId, report.batchId, report.batchId]);
    await moderate(moderator, published[0].id, 'remove');
    expect((await publishedReviews()).map(review => review.id)).not.toContain(published[0].id);
    expect(await publicRecruiterProfile(slug)).toMatchObject({ count: 6, average: 4 });
    // The removal reaches the cached directory on the next read as well.
    expect((await directoryEntries()).entries.find(candidate => candidate.key === slug)).toMatchObject({ average: 4, count: 6 });
    expect((await pendingReviews()).map(review => review.contributorName)).toEqual(['Jordan Reviewer']);

    // Re-uploading the identical file is a no-op, and everything is audit-logged.
    const again = await importCsv(moderator, 'sample-bulk.csv', csv);
    expect(again.duplicateBatch).toBe(true);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(8);
    expect((await recentActions(50)).map(action => action.action)).toEqual(
      expect.arrayContaining(['claim_submitted', 'claim_approved', 'quarantine', 'bulk_import']));
  });

  it('denies the wrong roles and quarantined contributors on every path', async () => {
    await resetDb();
    const moderatorUserId = (await createContributors('rr20-denied-moderator-', 1))[0].userId;
    await pool.query("UPDATE users SET role = 'moderator' WHERE id = $1", [moderatorUserId]);
    const actor: Actor = { userId: moderatorUserId, role: 'moderator' };
    const reviewer = (await createContributors('rr20-denied-reviewer-', 1))[0];
    const { rows: recruiter } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Denied Target', 'dd00ff11', now(), now()) RETURNING id::int AS id`);
    const slug = 'dd00ff11';
    const header = COLUMNS.join(',');
    const bulkReference = (await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
      VALUES ('rr20-denied-bulk', 'candidate', now(), now()) RETURNING id::int AS id, email_hmac`)).rows[0];
    const row = (reference: string, target: string, kind = 'recruiter') =>
      [kind, target, reference, '4', '2026-10-01', 'hired', 'true', '', '', '', '', ''].join(',');

    // Reviewers cannot moderate, quarantine, bulk-import or approve batches.
    await expect(moderate(reviewer, 1, 'approve')).rejects.toThrow('Forbidden');
    await expect(quarantine(reviewer, bulkReference.id, 'reason')).rejects.toThrow('Forbidden');
    await expect(importCsv(reviewer, 'x.csv', `${header}\n${row(bulkReference.email_hmac, slug)}`)).rejects.toThrow('Forbidden');
    await expect(approveAllFromBatch(reviewer, 1)).rejects.toThrow('Forbidden');
    // Moderators cannot submit reviews (the store reserves submissions for reviewers).
    await expect(submit(actor, recruiter[0].id, score(4))).rejects.toThrow('Forbidden');
    // A quarantined contributor's rows are rejected, not imported.
    await quarantine(actor, bulkReference.id, 'bad faith');
    const quarantinedReport = await importCsv(actor, 'q.csv', `${header}\n${row(bulkReference.email_hmac, slug)}`);
    expect(quarantinedReport.accepted).toBe(0);
    expect(quarantinedReport.rejected).toEqual([{ line: 2, reason: 'contributor is quarantined' }]);
    // Unknown targets and non-reviewer contributors are rejected row by row.
    const mixed = await importCsv(actor, 'm.csv', [
      header,
      row('rr20-denied-reviewer-1', 'no-such-slug'),
      row('rr20-denied-moderator-1', slug),
      row('rr20-denied-bulk', '99', 'firm'),
    ].join('\n'));
    expect(mixed.accepted).toBe(0);
    expect(mixed.rejected.map(rejected => rejected.reason)).toEqual([
      'unknown recruiter "no-such-slug"', 'contributor is not a reviewer', 'unknown firm "99"',
    ]);
    expect(OUTCOMES).toEqual(['hired', 'declined_offer', 'ghosted', 'still_interviewing']);
  });

  it('does not let a read that raced a removal republish the stale aggregate (4A)', async () => {
    await resetDb();
    // Five distinct approved contributors put the target over the threshold.
    const moderatorActor = (await createContributors('rr20-race-moderator-', 1))[0];
    await pool.query('UPDATE users SET role = $1 WHERE id = $2', ['moderator', moderatorActor.userId]);
    const moderator: Actor = { userId: moderatorActor.userId, role: 'moderator' };
    const contributors = await createContributors('rr20-race-', 5);
    const { rows: [recruiter] } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Race Target', 'race0001', now(), now()) RETURNING id::int AS id`);
    const reviewIds: number[] = [];
    for (const contributor of contributors) {
      const id = await submit(contributor, recruiter.id, score(4));
      reviewIds.push(id);
      await moderate(moderator, id, 'approve');
    }

    // A public read starts; while its store-wide aggregate query sits between the
    // database returning rows and the wrapper receiving them, a moderator removes
    // one approved review — that transaction commits and invalidates the caches.
    // The racing read may keep its own pre-decision value (it started first), but
    // it must not write that value back into the memo: the next directory read has
    // to show the post-decision truth, not the pre-removal aggregate for the TTL.
    const originalQuery = pool.query.bind(pool);
    let parkedRemoval = false;
    const spy = vi.spyOn(pool, 'query').mockImplementation((async (text: string, values?: unknown[]) => {
      const result = await originalQuery(text, values);
      if (!parkedRemoval && text.includes('WITH eligible')) {
        parkedRemoval = true;
        await moderate(moderator, reviewIds[0], 'remove');
      }
      return result;
    }) as unknown as typeof pool.query);
    const racedRead = await directoryEntries();
    spy.mockRestore();

    // The racing read started before the removal, so its own value is pre-decision;
    // pinning that keeps the contract honest — the fix is about the memo, not the
    // in-flight caller.
    expect(racedRead.entries.find(candidate => candidate.key === 'race0001'))
      .toMatchObject({ average: 4, count: 5 });
    // The next read recomputes: four distinct approved contributors are below the
    // threshold, so the aggregate and the trait chip are gone from the card.
    const after = await directoryEntries();
    const entry = after.entries.find(candidate => candidate.key === 'race0001');
    expect(entry).not.toHaveProperty('average');
    expect(entry).not.toHaveProperty('topTrait');
  });
});
