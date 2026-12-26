import { randomBytes } from 'node:crypto';
import pool from '../src/lib/db';
import { UserError } from '../src/lib/user-error';
import { transaction, quarantined, listingPublishes, type Actor } from './reviews';

// RR-15 recruiter right-of-reply. Only the verified owner of a listing (an approved
// profile claim, not sign-in: Clerk proves identity, the claim proves ownership)
// may answer approved feedback about their own listing. Replies start pending, are
// moderated like reviews, and never reveal anything about the feedback they answer
// on any public surface: the profile renders approved replies profile-level (see
// publishedReplies) because individual reviews are not public in the first place.
// Both reply surfaces also sit behind the same publication gate as every other
// public surface (listingPublishes): below it, a reply — or a slot to write one —
// would reveal that hidden approved feedback about the listing exists at all.

// A reply carries no free text — the site publishes none anywhere (the RR-20
// charter) — so the owner picks exactly one of the three fixed response types
// below. Fixed wording is also the privacy guarantee: a composed statement could
// quote, echo or identify the private experience it answers; one of three labels
// cannot. Anything longer the owner wants to say belongs in private feedback.
export type ReplyKind = 'mischaracterization' | 'disagree' | 'extenuating_circumstances';
// The three response types, in the order the form lists them.
export const REPLY_KINDS: readonly ReplyKind[] = ['mischaracterization', 'disagree', 'extenuating_circumstances'];
// What the public profile shows for each type: fixed wording, identical for every
// owner who picks it.
export const REPLY_KIND_LABELS: Record<ReplyKind, string> = {
  mischaracterization: 'This mischaracterizes what happened',
  disagree: 'I disagree with this assessment',
  extenuating_circumstances: 'There were extenuating circumstances',
};

export type ReplyAction = 'approve' | 'hide' | 'unhide' | 'remove';
// Terminal state 'removed' is reachable from every live state and never left.
const REPLY_TRANSITIONS: Record<ReplyAction, { from: string[]; to: string }> = {
  approve: { from: ['pending'], to: 'approved' },
  hide: { from: ['approved'], to: 'hidden' },
  unhide: { from: ['hidden'], to: 'approved' },
  remove: { from: ['pending', 'approved', 'hidden'], to: 'removed' },
};

// Opaque form references for the owner panel (RR-15 follow-up): the panel never
// renders a review id — element ids stay positional — so each answerable review
// gets one random token carried by the reply form, and submitReply resolves it
// back to the review inside the submission transaction. A token is a reference,
// never a permission: submission re-derives role, ownership, the approved-feedback
// rule and the publication threshold from the database, so a leaked or guessed
// token grants nothing. Tokens are stable for a review's lifetime (re-renders and
// resubmits see the same value) and die with their review (ON DELETE CASCADE).
export async function replyTokens(reviewIds: number[]): Promise<Map<number, string>> {
  const unique = [...new Set(reviewIds.filter(id => Number.isInteger(id) && id > 0))];
  if (!unique.length) return new Map();
  const read = (ids: number[]) => pool.query(
    'SELECT review_id::int AS review_id, token FROM rr8_reply_tokens WHERE review_id = ANY($1::bigint[])', [ids]);
  const tokens = new Map<number, string>(
    (await read(unique)).rows.map((row: { review_id: number; token: string }) => [Number(row.review_id), String(row.token)]));
  const missing = unique.filter(id => !tokens.has(id));
  if (missing.length) {
    // 18 random bytes → 24 url-safe characters with no padding: unguessable by
    // any practical measure. A concurrent render may insert the same rows first;
    // the loser's insert conflicts harmlessly and the re-read returns the winner's
    // tokens, so both renders agree on one value per review.
    const fresh = missing.map(() => randomBytes(18).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
    await pool.query(`INSERT INTO rr8_reply_tokens (review_id, token)
      SELECT review_id, token FROM unnest($1::bigint[], $2::text[]) AS t(review_id, token)
      ON CONFLICT DO NOTHING`, [missing, fresh]);
    for (const row of (await read(missing)).rows) tokens.set(Number(row.review_id), String(row.token));
  }
  return tokens;
}

// The author argument carries identity only (userId); role and ownership are both
// re-derived inside the transaction from the database, because sign-in is not
// ownership and form fields never decide authorization.
export async function submitReply(author: { userId: number }, token: string, rawKind: string): Promise<number> {
  const kind = typeof rawKind === 'string' ? rawKind.trim() : '';
  if (!(REPLY_KINDS as readonly string[]).includes(kind)) throw new UserError('Pick a response type');
  return transaction(async client => {
    const user = await client.query('SELECT role FROM users WHERE id = $1 FOR UPDATE', [author.userId]);
    if (!user.rowCount || user.rows[0].role !== 'recruiter') throw new UserError('Forbidden');
    if (await quarantined(client, author.userId)) throw new UserError('Quarantined');
    // The form's opaque reference resolves to one review of the listing. Garbage or
    // stale references stop here; the reference itself grants nothing.
    const reference = await client.query('SELECT review_id::bigint AS review_id FROM rr8_reply_tokens WHERE token = $1', [token]);
    if (!reference.rowCount) throw new UserError('Invalid response reference');
    const reviewId = Number(reference.rows[0].review_id);
    // The review must be the slot's current one (the one aggregates use), and its
    // slot must belong to a recruiter: firm-direct reviews (recruiter_id NULL) have
    // no listing owner to reply, so they are simply not found. The composite FK
    // rr8_current_review_fk already pins current reviews to their slot in the
    // database; the condition restates that contract at the write boundary.
    const review = await client.query(`SELECT r.status, s.recruiter_id
      FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id
      WHERE r.id = $1 AND s.current_review_id = $1 FOR UPDATE OF r`, [reviewId]);
    if (!review.rowCount || review.rows[0].recruiter_id === null) throw new UserError('Not found or forbidden');
    if (review.rows[0].status !== 'approved') throw new UserError('Only approved feedback can be answered');
    const claim = await client.query(`SELECT 1 FROM profile_claims
      WHERE user_id = $1 AND recruiter_id = $2 AND verified_at IS NOT NULL AND revoked_at IS NULL`,
      [author.userId, review.rows[0].recruiter_id]);
    if (!claim.rowCount) throw new UserError('Forbidden');
    // Reply slots open only once the listing itself publishes — the five-distinct-
    // approved threshold every public surface applies. A reply reveals that
    // approved feedback about the listing exists, and below the threshold nothing
    // else may say so. (The gate is best-effort against concurrent moderation of a
    // different contributor; publishedReplies re-checks it on every read, so a
    // reply can never surface under the threshold.)
    if (!(await listingPublishes(client, review.rows[0].recruiter_id)))
      throw new UserError('Reply slots open once your listing publishes');
    const reply = await client.query(`INSERT INTO rr8_replies (review_id, author_id, kind, status)
      VALUES ($1, $2, $3, 'pending')
      ON CONFLICT (review_id, author_id) WHERE status <> 'removed' DO NOTHING RETURNING id`,
      [reviewId, author.userId, kind]);
    if (!reply.rowCount) throw new UserError('Duplicate reply');
    return Number(reply.rows[0].id);
  });
}

export async function moderateReply(actor: Actor, replyId: number, action: ReplyAction): Promise<void> {
  if (actor.role !== 'moderator') throw new UserError('Forbidden');
  const transition = REPLY_TRANSITIONS[action];
  if (!transition) throw new UserError('Invalid action');
  await transaction(async client => {
    const reply = await client.query('SELECT review_id, author_id, status FROM rr8_replies WHERE id = $1 FOR UPDATE', [replyId]);
    if (!reply.rowCount || !transition.from.includes(reply.rows[0].status)) throw new UserError('Invalid transition or not found');
    const updated = await client.query('UPDATE rr8_replies SET status = $1 WHERE id = $2 AND status = ANY($3::text[]) RETURNING id',
      [transition.to, replyId, transition.from]);
    if (!updated.rowCount) throw new UserError('Invalid transition or not found');
    await client.query('INSERT INTO rr8_reply_decisions (reply_id, moderator_id, decision) VALUES ($1, $2, $3)',
      [replyId, actor.userId, action]);
    await client.query(`INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
      VALUES ($1, $2, 'Reply', $3, $4)`,
      [`reply_${action}`, actor.userId, replyId, JSON.stringify({ review_id: Number(reply.rows[0].review_id), author_id: Number(reply.rows[0].author_id) })]);
  });
}

export type PublishedReply = { kind: ReplyKind; createdAt: string };
// The public payload is exactly the fixed response type and when it was written:
// no free text, no review reference, no score, no contributor identity, no parent
// link. A reply renders only while all of these hold, each reversibly: the parent
// review is itself public (approved, current, not demoted by quarantine), the reply
// author is not actively quarantined, the author's claim on the listing is still
// verified and not revoked (the statement is the verified owner's voice — a revoked
// claim pulls it), and the listing publishes at all (listingPublishes, the same
// five-distinct-approved gate as every other public surface — otherwise a reply
// would reveal that approved feedback exists where nothing else says so). Capped
// at the 10 most recent so an owner cannot stack responses on old feedback.
export async function publishedReplies(slug: string): Promise<PublishedReply[]> {
  const { rows } = await pool.query(`WITH published_listing AS (
      SELECT s.recruiter_id
      FROM rr8_slots s
      JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
      JOIN recruiters rec ON rec.id = s.recruiter_id AND rec.public_slug = $1
      WHERE r.status = 'approved'
        AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
      GROUP BY s.recruiter_id HAVING COUNT(DISTINCT s.contributor_id) >= 5
    )
    SELECT rep.kind, rep.created_at
    FROM rr8_replies rep
    JOIN rr8_reviews r ON r.id = rep.review_id AND r.status = 'approved'
    JOIN rr8_slots s ON s.id = r.slot_id AND s.current_review_id = r.id
    JOIN published_listing p ON p.recruiter_id = s.recruiter_id
    WHERE rep.status = 'approved'
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = rep.author_id AND q.lifted_at IS NULL)
      AND EXISTS (SELECT 1 FROM profile_claims pc
        WHERE pc.user_id = rep.author_id AND pc.recruiter_id = s.recruiter_id
          AND pc.verified_at IS NOT NULL AND pc.revoked_at IS NULL)
    ORDER BY rep.created_at DESC, rep.id DESC LIMIT 10`, [slug]);
  return rows.map(row => ({ kind: row.kind as ReplyKind, createdAt: new Date(row.created_at).toISOString() }));
}
