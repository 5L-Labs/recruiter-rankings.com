import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { moderate, permanentlyDelete, submit, submitFirm, type Actor } from './reviews';
import { quarantine, liftQuarantine } from './quarantine';
import { moderateReply, publishedReplies, replyTokens, submitReply, REPLY_KINDS, type ReplyKind } from './replies';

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
const kind: ReplyKind = 'extenuating_circumstances';

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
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
// The opaque reference the panel would hand the owner's form for this review —
// exactly what replyTokens renders for it.
async function tokenFor(reviewId: number): Promise<string> {
  const token = (await replyTokens([reviewId])).get(reviewId);
  if (!token) throw new Error(`no reference ensured for review ${reviewId}`);
  return token;
}
async function approvedReply(reviewId: number, replyKind: ReplyKind = kind): Promise<number> {
  const id = await submitReply({ userId: owner }, await tokenFor(reviewId), replyKind);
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
    const replyId = await submitReply({ userId: owner }, await tokenFor(reviewId), kind);
    expect((await pool.query('SELECT status, author_id, review_id FROM rr8_replies WHERE id = $1', [replyId])).rows[0])
      .toEqual({ status: 'pending', author_id: String(owner), review_id: String(reviewId) });
    expect(await publishedReplies(slug)).toEqual([]);
    await moderateReply(moderator, replyId, 'approve');
    const published = await publishedReplies(slug);
    expect(published).toEqual([{ kind, createdAt: expect.any(String) }]);
    // The public payload carries exactly the fixed response type and when it was
    // written: no free text, no review reference, score, or contributor identity.
    expect(Object.keys(published[0]).sort()).toEqual(['createdAt', 'kind']);
    expect(await publishedReplies(otherSlug)).toEqual([]);
    expect((await pool.query('SELECT decision FROM rr8_reply_decisions WHERE reply_id = $1', [replyId])).rows)
      .toEqual([{ decision: 'approve' }]);
    const audit = await pool.query(`SELECT action, subject_type, subject_id::int AS subject_id FROM rr8_audit_actions WHERE subject_id = $1 ORDER BY id`, [replyId]);
    expect(audit.rows).toEqual([{ action: 'reply_approve', subject_type: 'Reply', subject_id: replyId }]);
  });

  it('denies replies without an approved ownership claim: sign-in is not ownership', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const token = await tokenFor(reviewId);
    await expect(submitReply({ userId: unverifiedOwner }, token, kind)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: revokedOwner }, token, kind)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: owner }, token, kind)).resolves.toBeGreaterThan(0);
    // A second owner with a verified claim on a different listing cannot answer
    // this one — a valid reference to another listing's feedback is still forbidden.
    const { reviewIds: otherReviews } = await publishListing(otherRecruiter, 5);
    const foreign = await tokenFor(otherReviews[0]);
    await expect(submitReply({ userId: owner }, foreign, kind)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: ownerOfOther }, token, kind)).rejects.toThrow('Forbidden');
    // Non-recruiter roles can never reply.
    await expect(submitReply({ userId: candidate.userId }, token, kind)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: moderator.userId }, token, kind)).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: 999999999 }, token, kind)).rejects.toThrow('Forbidden');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_replies')).rows[0].count).toBe(1);
  });

  it('only current, approved feedback about the listing can be answered', async () => {
    const firm = await insertCompany('Synthetic Firm');
    const firmReview = await submitFirm(candidate, firm, score(4));
    await moderate(moderator, firmReview, 'approve');
    await expect(submitReply({ userId: owner }, await tokenFor(firmReview), kind)).rejects.toThrow('Not found or forbidden');
    await expect(submitReply({ userId: owner }, 'no-such-reference', kind)).rejects.toThrow('Invalid response reference');

    const pending = await submit(candidate, recruiter, score(4));
    await expect(submitReply({ userId: owner }, await tokenFor(pending), kind)).rejects.toThrow('Only approved feedback can be answered');
    await moderate(moderator, pending, 'remove');
    await expect(submitReply({ userId: owner }, await tokenFor(pending), kind)).rejects.toThrow('Only approved feedback can be answered');
    // A removed review still occupies its slot, so its contributor cannot swap in a
    // second review for the owner to answer either.
    await expect(submit(candidate, recruiter, score(4))).rejects.toThrow('Duplicate');
  });

  it('accepts exactly the three fixed response types, at the store and the database', async () => {
    const { reviewIds } = await publishListing();
    // All three kinds store, round-trip, and publish.
    for (let index = 0; index < REPLY_KINDS.length; index++) {
      const replyId = await submitReply({ userId: owner }, await tokenFor(reviewIds[index]), REPLY_KINDS[index]);
      await moderateReply(moderator, replyId, 'approve');
    }
    const published = await publishedReplies(slug);
    expect(published.map(reply => reply.kind).sort()).toEqual([...REPLY_KINDS].sort());
    expect(Object.keys(published[0]).sort()).toEqual(['createdAt', 'kind']);
    // Whitespace around a valid type is form noise, not a different answer.
    const trimmed = await submitReply({ userId: owner }, await tokenFor(reviewIds[3]), '  disagree  ');
    expect((await pool.query('SELECT kind FROM rr8_replies WHERE id = $1', [trimmed])).rows[0].kind).toBe('disagree');
    // Anything else refuses: wrong case, truncations, impostors, empty, non-strings.
    const reviewId = reviewIds[4];
    const token = await tokenFor(reviewId);
    for (const bad of ['', '   ', 'Disagree', 'DISAGREE', 'extenuating', 'mischaracterization!', 'flattery'])
      await expect(submitReply({ userId: owner }, token, bad)).rejects.toThrow('Pick a response type');
    await expect(submitReply({ userId: owner }, token, undefined as unknown as string)).rejects.toThrow('Pick a response type');
    await expect(submitReply({ userId: owner }, token, 42 as unknown as string)).rejects.toThrow('Pick a response type');
    // The database CHECK is the backstop for direct writes: no row can ever carry a
    // response type the store never offered.
    await expect(pool.query(`INSERT INTO rr8_replies (review_id, author_id, kind, status)
      VALUES ($1, $2, 'flattery', 'pending')`, [reviewId, owner])).rejects.toMatchObject({ code: '23514' });
    // And there is no free-text column at all: the fresh-install shape has none.
    expect((await pool.query(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_name = 'rr8_replies' AND column_name = 'body'`)).rows[0].n).toBe(0);
  });

  it('hands each answerable review one stable opaque reference, and a reference is never a permission', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const first = await replyTokens([reviewId]);
    expect(first.get(reviewId)).toMatch(/^[A-Za-z0-9_-]{24}$/);
    // Stable across renders: re-requesting returns the same token, never a fresh one.
    expect((await replyTokens([reviewId])).get(reviewId)).toBe(first.get(reviewId));
    // Distinct per review; batch calls dedupe; an empty batch is an empty map.
    const tokens = await replyTokens([reviewId, reviewIds[1], reviewIds[1]]);
    expect(tokens.size).toBe(2);
    expect(tokens.get(reviewIds[1])).not.toBe(tokens.get(reviewId));
    expect(await replyTokens([])).toEqual(new Map());
    // A garbage reference never resolves.
    await expect(submitReply({ userId: owner }, 'not-a-reference', 'disagree')).rejects.toThrow('Invalid response reference');
    // The reference alone grants nothing: roles are re-derived inside the store, so
    // even a valid reference answers nobody but the verified owner.
    await expect(submitReply({ userId: candidate.userId }, first.get(reviewId)!, 'disagree')).rejects.toThrow('Forbidden');
    await expect(submitReply({ userId: moderator.userId }, first.get(reviewId)!, 'disagree')).rejects.toThrow('Forbidden');
    expect((await pool.query('SELECT count(*)::int AS n FROM rr8_replies')).rows[0].n).toBe(0);
  });

  it('allows one live reply per author per review, freed again by moderator removal', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const token = await tokenFor(reviewId);
    const first = await submitReply({ userId: owner }, token, kind);
    await expect(submitReply({ userId: owner }, token, 'disagree')).rejects.toThrow('Duplicate reply');
    await moderateReply(moderator, first, 'remove');
    const second = await submitReply({ userId: owner }, token, 'mischaracterization');
    expect(second).toBeGreaterThan(first);
    await expect(submitReply({ userId: owner }, token, 'disagree')).rejects.toThrow('Duplicate reply');
  });

  it('walks the moderation transitions, writes the decision and audit log, and stays reversible', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const replyId = await submitReply({ userId: owner }, await tokenFor(reviewId), kind);
    // Invalid transitions from pending.
    await expect(moderateReply(moderator, replyId, 'hide')).rejects.toThrow('Invalid transition');
    await expect(moderateReply(moderator, replyId, 'unhide')).rejects.toThrow('Invalid transition');
    await expect(moderateReply(candidate, replyId, 'approve')).rejects.toThrow('Forbidden');
    await expect(moderateReply({ userId: 999999999, role: 'moderator' }, replyId, 'approve')).rejects.toMatchObject({ code: '23503' });
    await moderateReply(moderator, replyId, 'approve');
    expect(await publishedReplies(slug)).toHaveLength(1);
    await expect(moderateReply(moderator, replyId, 'approve')).rejects.toThrow('Invalid transition');
    // Hiding pulls the statement off the profile; unhiding restores it exactly.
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
    await expect(submitReply({ userId: owner }, await tokenFor(reviewId2), kind))
      .rejects.toThrow('Only approved feedback can be answered');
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
    await expect(submitReply({ userId: owner }, await tokenFor(reviewId2), kind)).rejects.toThrow('Quarantined');
    await liftQuarantine(moderator, owner);
  });

  it('keeps reply slots and published replies behind the publication threshold, reversibly (audit)', async () => {
    // Two approved reviews from two distinct contributors: the public aggregate is
    // hidden, and no reply surface may reveal that approved feedback exists.
    const first = await approvedReview();
    await approvedReview();
    await expect(submitReply({ userId: owner }, await tokenFor(first), kind))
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

  it('cascades the reply and its reference away when the parent review is permanently deleted, leaving the logs intact', async () => {
    const { reviewIds } = await publishListing();
    const reviewId = reviewIds[0];
    const replyId = await approvedReply(reviewId);
    await permanentlyDelete(moderator, reviewId);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_replies WHERE id = $1', [replyId])).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reply_tokens WHERE review_id = $1', [reviewId])).rows[0].count).toBe(0);
    expect(await publishedReplies(slug)).toEqual([]);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reply_decisions WHERE reply_id = $1', [replyId])).rows[0].count).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_audit_actions WHERE subject_type = \'Reply\' AND subject_id = $1', [replyId])).rows[0].count).toBe(1);
  });
});
