import pool from '../src/lib/db';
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

export const REPLY_MIN = 2;
// Legacy review responses allowed 5000 characters (web/app/models/review_response.rb);
// replies here are a short public statement next to structured feedback, so the cap
// is deliberately tighter and the difference is documented rather than inherited.
export const REPLY_MAX = 2000;
// A verbatim run of 6+ words (and at least 20 characters) is a quote, not chance.
// Six words is far past the longest phrase two strangers write identically, and
// short enough that any real quote is caught, partial or whole.
const QUOTE_WORDS = 6;
const QUOTE_MIN_CHARS = 20;

export function normalizeForQuote(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}
// Rejects a reply that quotes the private free-text corpus (RR-9 intake messages)
// verbatim. The corpus is passed in, not fetched: the store must not depend on
// the demo intake tables, and the caller that owns the corpus is the one forced to
// remember it exists — rr20-demo/replies.test.ts pins that wiring end to end.
export function quotesPrivateText(body: string, corpus: string[]): boolean {
  const normalized = normalizeForQuote(body);
  if (!normalized) return false;
  for (const text of corpus) {
    if (!text) continue;
    const words = normalizeForQuote(text).split(' ');
    for (let start = 0; start + QUOTE_WORDS <= words.length; start++) {
      const window = words.slice(start, start + QUOTE_WORDS).join(' ');
      if (window.length >= QUOTE_MIN_CHARS && normalized.includes(window)) return true;
    }
  }
  return false;
}

export type ReplyAction = 'approve' | 'hide' | 'unhide' | 'remove';
// Terminal state 'removed' is reachable from every live state and never left.
const REPLY_TRANSITIONS: Record<ReplyAction, { from: string[]; to: string }> = {
  approve: { from: ['pending'], to: 'approved' },
  hide: { from: ['approved'], to: 'hidden' },
  unhide: { from: ['hidden'], to: 'approved' },
  remove: { from: ['pending', 'approved', 'hidden'], to: 'removed' },
};

// The author argument carries identity only (userId); role and ownership are both
// re-derived inside the transaction from the database, because sign-in is not
// ownership and form fields never decide authorization.
export async function submitReply(author: { userId: number }, reviewId: number, rawBody: string, privateText: string[] = []): Promise<number> {
  const body = typeof rawBody === 'string' ? rawBody.trim() : '';
  if (body.length < REPLY_MIN) throw new Error(`A response needs at least ${REPLY_MIN} characters`);
  if (body.length > REPLY_MAX) throw new Error(`A response is capped at ${REPLY_MAX} characters`);
  if (quotesPrivateText(body, privateText)) throw new Error('A response cannot quote private feedback verbatim');
  return transaction(async client => {
    const user = await client.query('SELECT role FROM users WHERE id = $1 FOR UPDATE', [author.userId]);
    if (!user.rowCount || user.rows[0].role !== 'recruiter') throw new Error('Forbidden');
    if (await quarantined(client, author.userId)) throw new Error('Quarantined');
    // The review must be the slot's current one (the one aggregates use), and its
    // slot must belong to a recruiter: firm-direct reviews (recruiter_id NULL) have
    // no listing owner to reply, so they are simply not found. The composite FK
    // rr8_current_review_fk already pins current reviews to their slot in the
    // database; the condition restates that contract at the write boundary.
    const review = await client.query(`SELECT r.status, s.recruiter_id
      FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id
      WHERE r.id = $1 AND s.current_review_id = $1 FOR UPDATE OF r`, [reviewId]);
    if (!review.rowCount || review.rows[0].recruiter_id === null) throw new Error('Not found or forbidden');
    if (review.rows[0].status !== 'approved') throw new Error('Only approved feedback can be answered');
    const claim = await client.query(`SELECT 1 FROM profile_claims
      WHERE user_id = $1 AND recruiter_id = $2 AND verified_at IS NOT NULL AND revoked_at IS NULL`,
      [author.userId, review.rows[0].recruiter_id]);
    if (!claim.rowCount) throw new Error('Forbidden');
    // Reply slots open only once the listing itself publishes — the five-distinct-
    // approved threshold every public surface applies. A reply reveals that
    // approved feedback about the listing exists, and below the threshold nothing
    // else may say so. (The gate is best-effort against concurrent moderation of a
    // different contributor; publishedReplies re-checks it on every read, so a
    // reply can never surface under the threshold.)
    if (!(await listingPublishes(client, review.rows[0].recruiter_id)))
      throw new Error('Reply slots open once your listing publishes');
    const reply = await client.query(`INSERT INTO rr8_replies (review_id, author_id, body, status)
      VALUES ($1, $2, $3, 'pending')
      ON CONFLICT (review_id, author_id) WHERE status <> 'removed' DO NOTHING RETURNING id`,
      [reviewId, author.userId, body]);
    if (!reply.rowCount) throw new Error('Duplicate reply');
    return Number(reply.rows[0].id);
  });
}

export async function moderateReply(actor: Actor, replyId: number, action: ReplyAction): Promise<void> {
  if (actor.role !== 'moderator') throw new Error('Forbidden');
  const transition = REPLY_TRANSITIONS[action];
  if (!transition) throw new Error('Invalid action');
  await transaction(async client => {
    const reply = await client.query('SELECT review_id, author_id, status FROM rr8_replies WHERE id = $1 FOR UPDATE', [replyId]);
    if (!reply.rowCount || !transition.from.includes(reply.rows[0].status)) throw new Error('Invalid transition or not found');
    const updated = await client.query('UPDATE rr8_replies SET status = $1 WHERE id = $2 AND status = ANY($3::text[]) RETURNING id',
      [transition.to, replyId, transition.from]);
    if (!updated.rowCount) throw new Error('Invalid transition or not found');
    await client.query('INSERT INTO rr8_reply_decisions (reply_id, moderator_id, decision) VALUES ($1, $2, $3)',
      [replyId, actor.userId, action]);
    await client.query(`INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
      VALUES ($1, $2, 'Reply', $3, $4)`,
      [`reply_${action}`, actor.userId, replyId, JSON.stringify({ review_id: Number(reply.rows[0].review_id), author_id: Number(reply.rows[0].author_id) })]);
  });
}

export type PublishedReply = { body: string; createdAt: string };
// The public payload is exactly the recruiter's own words and when they were
// written: no review reference, no score, no contributor identity, no parent link.
// A reply renders only while all of these hold, each reversibly: the parent review
// is itself public (approved, current, not demoted by quarantine), the reply author
// is not actively quarantined, the author's claim on the listing is still verified
// and not revoked (the statement is the verified owner's voice — a revoked claim
// pulls it), and the listing publishes at all (listingPublishes, the same
// five-distinct-approved gate as every other public surface — otherwise a reply
// would reveal that approved feedback exists where nothing else says so). Capped
// at the 10 most recent so a prolific owner cannot turn their profile into a wall
// of text.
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
    SELECT rep.body, rep.created_at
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
  return rows.map(row => ({ body: row.body, createdAt: new Date(row.created_at).toISOString() }));
}
