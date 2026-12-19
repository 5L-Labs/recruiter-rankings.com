import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { moderate, permanentlyDelete, submit, submitFirm, type Actor } from './reviews';
import { quarantine, liftQuarantine } from './quarantine';
import { moderateReply, publishedReplies, quotesPrivateText, REPLY_MAX, submitReply } from './replies';

let recruiter: number;
let otherRecruiter: number;
let owner: number;
let ownerOfOther: number;
let unverifiedOwner: number;
let revokedOwner: number;
let candidate: Actor;
let moderator: Actor;
const slug = 'RR-0001';
const otherSlug = 'RR-0002';
const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n } });
const body = 'Thank you for the structured feedback. We have tightened our interview scheduling this quarter and welcome further notes on responsiveness.';

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions CASCADE');
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  recruiter = await insertRecruiter({ name: 'Synthetic Name', slug });
  otherRecruiter = await insertRecruiter({ name: 'Other Name', slug: otherSlug });
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at) VALUES
    ('rr15-owner', 'recruiter', now(), now()),
    ('rr15-owner-other', 'recruiter', now(), now()),
    ('rr15-owner-unverified', 'recruiter', now(), now()),
    ('rr15-owner-revoked', 'recruiter', now(), now()),
    ('rr15-candidate', 'candidate', now(), now()),
    ('rr15-moderator', 'moderator', now(), now())
    RETURNING id, role`);
  [owner, ownerOfOther, unverifiedOwner, revokedOwner] = users.rows.map(row => Number(row.id));
  candidate = { userId: Number(users.rows[4].id), role: 'candidate' };
  moderator = { userId: Number(users.rows[5].id), role: 'moderator' };
  await pool.query(`INSERT INTO profile_claims (recruiter_id, user_id, verification_method, verified_at, revoked_at, created_at, updated_at) VALUES
    ($1, $2, 'li', now(), NULL, now(), now()),
    ($3, $4, 'li', now(), NULL, now(), now()),
    ($1, $5, 'li', NULL, NULL, now(), now()),
    ($1, $6, 'li', now(), now(), now(), now())`,
    [recruiter, owner, otherRecruiter, ownerOfOther, unverifiedOwner, revokedOwner]);
});
afterAll(() => pool.end());

let contributorCounter = 0;
async function newCandidate(): Promise<Actor> {
  contributorCounter += 1;
  const id = Number((await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    VALUES ('rr15-contributor-${contributorCounter}', 'candidate', now(), now()) RETURNING id`)).rows[0].id);
  return { userId: id, role: 'candidate' };
}
async function approvedReview(targetRecruiter = recruiter, contributor?: Actor): Promise<number> {
  const id = await submit(contributor ?? await newCandidate(), targetRecruiter, score(4));
  await moderate(moderator, id, 'approve');
  return id;
}
async function approvedReply(reviewId: number, text = body): Promise<number> {
  const id = await submitReply({ userId: owner }, reviewId, text);
  await moderateReply(moderator, id, 'approve');
  return id;
}
// Reply slots open only once the listing publishes (listingPublishes, the same
// five-distinct-approved threshold as every public surface), so a permitted reply
// first needs enough distinct approved contributors below it.
async function publishListing(targetRecruiter = recruiter, extra = 5): Promise<{ reviewIds: number[]; contributors: Actor[] }> {
  const reviewIds: number[] = [];
  const contributors: Actor[] = [];
  for (let i = 0; i < extra; i++) {
    const contributor = await newCandidate();
    contributors.push(contributor);
    reviewIds.push(await approvedReview(targetRecruiter, contributor));
  }
  return { reviewIds, contributors };
}

describe('RR-15 recruiter right-of-reply', () => {
  it('lets a verified owner answer approved feedback, pending until moderated, then public profile-level', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const replyId = await submitReply({ userId: owner }, reviewId, body);
    expect((await pool.query('SELECT status, author_id, review_id FROM rr8_replies WHERE id = $1', [replyId])).rows[0])
      .toEqual({ status: 'pending', author_id: String(owner), review_id: String(reviewId) });
    expect(await publishedReplies(slug)).toEqual([]);
    await moderateReply(moderator, replyId, 'approve');
    const published = await publishedReplies(slug);
    expect(published).toEqual([{ body, createdAt: expect.any(String) }]);
    // The public payload carries exactly the recruiter's words and nothing else:
    // no review reference, score, or contributor identity rides along.
    expect(Object.keys(published[0]).sort()).toEqual(['body', 'createdAt']);
    expect(await publishedReplies(otherSlug)).toEqual([]);
    expect((await pool.query('SELECT decision FROM rr8_reply_decisions WHERE reply_id = $1', [replyId])).rows)
      .toEqual([{ decision: 'approve' }]);
    const audit = await pool.query(`SELECT action, subject_type, subject_id::int AS subject_id FROM rr8_audit_actions WHERE subject_id = $1 ORDER BY id`, [replyId]);
    expect(audit.rows).toEqual([{ action: 'reply_approve', subject_type: 'Reply', subject_id: replyId }]);
  });

  it('denies replies without an approved ownership claim: sign-in is not ownership', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    await expect(submitReply({ userId: unverifiedOwner }, reviewId, body)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: revokedOwner }, reviewId, body)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: owner }, reviewId, body)).resolves.toBeGreaterThan(0);
    // A second owner with a verified claim on a different listing cannot answer this one.
    const foreign = await approvedReview(otherRecruiter);
    await expect(submitReply({ userId: owner }, foreign, body)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: ownerOfOther }, reviewId, body)).rejects.toThrow('Forbidden');
    // Non-recruiter roles can never reply.
    await expect(submitReply({ userId: candidate.userId }, reviewId, body)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: moderator.userId }, reviewId, body)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: 999999999 }, reviewId, body)).rejects.toThrow('Forbidden');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_replies')).rows[0].count).toBe(1);
  });

  it('only current, approved feedback about the listing can be answered', async () => {
    const firm = await insertCompany('Synthetic Firm');
    const firmReview = await submitFirm(candidate, firm, score(4));
    await moderate(moderator, firmReview, 'approve');
    await expect(submitReply({ userId: owner }, firmReview, body)).rejects.toThrow('Not found or forbidden');
    await expect(submitReply({ userId: owner }, 999999999, body)).rejects.toThrow('Not found or forbidden');

    const pending = await submit(candidate, recruiter, score(4));
    await expect(submitReply({ userId: owner }, pending, body)).rejects.toThrow('Only approved feedback can be answered');
    await moderate(moderator, pending, 'remove');
    await expect(submitReply({ userId: owner }, pending, body)).rejects.toThrow('Only approved feedback can be answered');
    // A removed review still occupies its slot, so its contributor cannot swap in a
    // second review for the owner to answer either.
    await expect(submit(candidate, recruiter, score(4))).rejects.toThrow('Duplicate');
  });

  it('caps length and rejects verbatim quotes of the private corpus', async () => {
    const { reviewIds } = await publishListing();
    let reviewId = reviewIds[0];
    await expect(submitReply({ userId: owner }, reviewId, 'x')).rejects.toThrow('at least 2');
    await expect(submitReply({ userId: owner }, reviewId, `x${' '.repeat(REPLY_MAX)}`)).rejects.toThrow('at least 2');
    await expect(submitReply({ userId: owner }, reviewId, `${'x'.repeat(REPLY_MAX)}x`)).rejects.toThrow('capped at');
    const exact = await submitReply({ userId: owner }, reviewId, 'x'.repeat(REPLY_MAX));
    expect((await pool.query('SELECT body FROM rr8_replies WHERE id = $1', [exact])).rows[0].body).toHaveLength(REPLY_MAX);
    reviewId = reviewIds[1];
    const trimmed = await submitReply({ userId: owner }, reviewId, '  spaced out  ');
    expect((await pool.query('SELECT body FROM rr8_replies WHERE id = $1', [trimmed])).rows[0].body).toBe('spaced out');

    const corpus = ['They ghosted me after three interviews in March and never reimbursed the travel'];
    reviewId = reviewIds[2];
    await expect(submitReply({ userId: owner }, reviewId, 'As the recruiter here I dispute that they ghosted me after three interviews in March and never reimbursed the travel claim.', corpus))
      .rejects.toThrow('cannot quote private feedback');
    // A paraphrase of the same substance is welcome: the rule is about verbatim text, not topics.
    await expect(submitReply({ userId: owner }, reviewId, 'I dispute the account of how our March process ended; travel costs were reimbursed in April.', corpus))
      .resolves.toBeGreaterThan(0);
    // Five verbatim words are chance; six are a quote.
    await expect(quotesPrivateText('ghosted me after three interviews', corpus)).toBe(false);
    await expect(quotesPrivateText('ghosted me after three interviews in', corpus)).toBe(true);
    expect(quotesPrivateText('ghosted me after three interviews in', ['short', 'tiny corpus'])).toBe(false);
    await expect(quotesPrivateText('', corpus)).toBe(false);
  });

  it('allows one live reply per author per review, freed again by moderator removal', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const first = await submitReply({ userId: owner }, reviewId, body);
    await expect(submitReply({ userId: owner }, reviewId, 'A second attempt at the same feedback.')).rejects.toThrow('Duplicate reply');
    await moderateReply(moderator, first, 'remove');
    const second = await submitReply({ userId: owner }, reviewId, 'A calmer response, after moderation removed the first.');
    expect(second).toBeGreaterThan(first);
    await expect(submitReply({ userId: owner }, reviewId, 'Another one.')).rejects.toThrow('Duplicate reply');
  });

  it('walks the moderation transitions, writes the decision and audit log, and stays reversible', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const replyId = await submitReply({ userId: owner }, reviewId, body);
    // Invalid transitions from pending.
    await expect(moderateReply(moderator, replyId, 'hide')).rejects.toThrow('Invalid transition');
    await expect(moderateReply(moderator, replyId, 'unhide')).rejects.toThrow('Invalid transition');
    await expect(moderateReply(candidate, replyId, 'approve')).rejects.toThrow('Forbidden');
    await expect(moderateReply({ userId: 999999999, role: 'moderator' }, replyId, 'approve')).rejects.toMatchObject({ code: '23503' });
    await moderateReply(moderator, replyId, 'approve');
    expect(await publishedReplies(slug)).toHaveLength(1);
    await expect(moderateReply(moderator, replyId, 'approve')).rejects.toThrow('Invalid transition');
    // Hiding pulls the statement off the profile; unhiding restores it byte for byte.
    await moderateReply(moderator, replyId, 'hide');
    expect(await publishedReplies(slug)).toEqual([]);
    await expect(moderateReply(moderator, replyId, 'hide')).rejects.toThrow('Invalid transition');
    await moderateReply(moderator, replyId, 'unhide');
    expect(await publishedReplies(slug)).toHaveLength(1);
    // Removal is terminal and final.
    await moderateReply(moderator, replyId, 'remove');
    expect(await publishedReplies(slug)).toEqual([]);
    for (const action of ['approve', 'hide', 'unhide', 'remove'] as const)
      await expect(moderateReply(moderator, replyId, action)).rejects.toThrow('Invalid transition');
    expect((await pool.query('SELECT decision FROM rr8_reply_decisions WHERE reply_id = $1 ORDER BY id', [replyId])).rows)
      .toEqual([{ decision: 'approve' }, { decision: 'hide' }, { decision: 'unhide' }, { decision: 'remove' }]);
    expect((await pool.query(`SELECT action FROM rr8_audit_actions WHERE subject_type = 'Reply' AND subject_id = $1 ORDER BY id`, [replyId])).rows)
      .toEqual([{ action: 'reply_approve' }, { action: 'reply_hide' }, { action: 'reply_unhide' }, { action: 'reply_remove' }]);
    expect((await pool.query('SELECT status FROM rr8_replies WHERE id = $1', [replyId])).rows[0].status).toBe('removed');
  });

  it('stops showing the reply when the parent review stops being public, and returns when the moderator re-approves', async () => {
    // Six-plus distinct contributors throughout: removing or quarantining one parent
    // still leaves the listing publishing (five), so this exercises the parent link
    // itself, not the publication threshold — the next test pins that.
    await publishListing();
    const reviewId = await approvedReview();
    await approvedReply(reviewId);
    expect(await publishedReplies(slug)).toHaveLength(1);
    // Removing the review stops the display while the reply stays stored.
    await moderate(moderator, reviewId, 'remove');
    expect(await publishedReplies(slug)).toEqual([]);
    expect((await pool.query('SELECT status FROM rr8_replies WHERE review_id = $1', [reviewId])).rows[0].status).toBe('approved');

    // A second contributor's review is what RR-19 quarantine demotes: their review drops
    // out of public aggregates, and the owner's reply on it drops with it.
    const reviewer = await newCandidate();
    const reviewId2 = await approvedReview(recruiter, reviewer);
    await approvedReply(reviewId2);
    expect(await publishedReplies(slug)).toHaveLength(1);
    // Quarantining the contributor demotes their review (RR-19) and the reply with it.
    await quarantine(moderator, reviewer.userId, 'synthetic test');
    expect(await publishedReplies(slug)).toEqual([]);
    await expect(submitReply({ userId: owner }, reviewId2, 'One more note while the contributor is quarantined.')).rejects.toThrow('Only approved feedback can be answered');
    await liftQuarantine(moderator, reviewer.userId);
    expect(await publishedReplies(slug)).toEqual([]);
    await moderate(moderator, reviewId2, 'approve');
    expect(await publishedReplies(slug)).toHaveLength(1);

    // Quarantining the reply author pulls their own statement from the profile; lifting restores it.
    await quarantine(moderator, owner, 'synthetic test');
    expect(await publishedReplies(slug)).toEqual([]);
    await liftQuarantine(moderator, owner);
    expect(await publishedReplies(slug)).toHaveLength(1);
    await quarantine(moderator, owner, 'synthetic test');
    await expect(submitReply({ userId: owner }, reviewId2, 'Replying while quarantined myself.')).rejects.toThrow('Quarantined');
    await liftQuarantine(moderator, owner);
  });

  it('keeps reply slots and published replies behind the publication threshold, reversibly (audit)', async () => {
    // Two approved reviews from two distinct contributors: the public aggregate is
    // hidden, and no reply surface may reveal that approved feedback exists.
    const first = await approvedReview();
    await approvedReview();
    await expect(submitReply({ userId: owner }, first, body))
      .rejects.toThrow('Reply slots open once your listing publishes');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_replies')).rows[0].count).toBe(0);
    // Three more distinct contributors put the listing over the threshold, and a
    // reply made now is public — but it follows the threshold back down: when
    // moderation drops the listing below five distinct contributors again, the
    // reply stops rendering no matter its own status.
    const { reviewIds, contributors } = await publishListing(recruiter, 3);
    const replyId = await approvedReply(reviewIds[0]);
    expect(await publishedReplies(slug)).toHaveLength(1);
    await quarantine(moderator, contributors[1].userId, 'synthetic test');
    expect(await publishedReplies(slug)).toEqual([]);
    expect((await pool.query('SELECT status FROM rr8_replies WHERE id = $1', [replyId])).rows[0].status).toBe('approved');
    // Reversible like every threshold surface: lifting the quarantine and
    // re-approving the demoted review republishes the reply with it.
    await liftQuarantine(moderator, contributors[1].userId);
    await moderate(moderator, reviewIds[1], 'approve');
    expect(await publishedReplies(slug)).toHaveLength(1);
    // A revoked claim pulls the statement too: it is the verified owner's voice,
    // and a revoked owner's words are no longer the listing's.
    await pool.query('UPDATE profile_claims SET revoked_at = now() WHERE user_id = $1 AND recruiter_id = $2', [owner, recruiter]);
    expect(await publishedReplies(slug)).toEqual([]);
    await pool.query('UPDATE profile_claims SET revoked_at = NULL WHERE user_id = $1 AND recruiter_id = $2', [owner, recruiter]);
    expect(await publishedReplies(slug)).toHaveLength(1);
  });

  it('cascades the reply away when the parent review is permanently deleted, leaving the logs intact', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const replyId = await approvedReply(reviewId);
    await permanentlyDelete(moderator, reviewId);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_replies WHERE id = $1', [replyId])).rows[0].count).toBe(0);
    expect(await publishedReplies(slug)).toEqual([]);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reply_decisions WHERE reply_id = $1', [replyId])).rows[0].count).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_audit_actions WHERE subject_type = \'Reply\' AND subject_id = $1', [replyId])).rows[0].count).toBe(1);
  });
});
