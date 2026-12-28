import pool from '../src/lib/db';
import { listingPublishes } from '../reviews/reviews';
import { replyTokens, type ReplyKind } from '../reviews/replies';
import type { SessionUser } from './session';

// RR-15 app reads. Writes go through reviews/replies.ts (submitReply, moderateReply);
// the public profile read is the store's publishedReplies. These two reads are the
// owner's redacted view of their own listing and the owner-moderator's reply queue.

export type OwnerReply = { replyId: number; kind: ReplyKind; status: 'pending' | 'approved' | 'hidden' | 'removed'; createdAt: string };
export type OwnerReviewRow = {
  // Opaque form reference for this row (RR-15 follow-up): the reply form carries
  // the token, not a review id, and submitReply resolves it inside the submission
  // transaction. Element ids stay positional, and rows sort by quarter then id —
  // never by the review date, which the subject could align against placement
  // records.
  token: string;
  // The quarter each published review arrived in, e.g. "Q4 2026" — the coarse
  // handle a response is anchored to. Anything finer (rating, exact date,
  // outcome, recommendation) would identify its contributor to the subject.
  quarter: string;
  replies: OwnerReply[];
};
export type OwnerPanel = { publishes: boolean; repliesPending: number; reviews: OwnerReviewRow[] };

// The verified owner's view of their own listing: the feedback that is currently
// public about them, reduced to the quarter each review arrived in. A full review
// row would identify its contributor to the subject — a date plus an outcome
// usually does — so the panel carries no rating, no exact date, no outcome and
// no recommendation, only the quarter and the owner's own responses. Only a
// verified claim on THIS listing opens the panel; sign-in alone, or a verified
// claim on a different listing, returns null. Below the publication threshold
// (listingPublishes — the same five-distinct-approved rule as every public
// surface) even the quarters are withheld: knowing which reviews exist would
// reveal that hidden approved feedback is being collected, and a reply to one
// could surface that fact.
//
// Small quarters lose their labels too (audit follow-up): a quarter holding fewer
// than five published rows narrows the candidate set enough that the subject
// could match a row to one of their own placement records, so every such quarter
// folds into one "Other quarters" bucket (same threshold as the publication gate).
// The bucket's rows sort by id alone — a small-but-recent quarter can never be
// recognized by sitting at the top, so recency leaks no more than the label does.
export async function ownerReplyPanel(user: SessionUser, slug: string): Promise<OwnerPanel | null> {
  const claim = await pool.query(`SELECT c.recruiter_id::int AS recruiter_id
    FROM profile_claims c JOIN recruiters r ON r.id = c.recruiter_id
    WHERE c.user_id = $1 AND r.public_slug = $2 AND c.verified_at IS NOT NULL AND c.revoked_at IS NULL`,
    [user.userId, slug]);
  if (!claim.rowCount) return null;
  // RR-36: the threshold check and the rows come from one snapshot. As two separate
  // statements, a removal committing between them could render four rows for a
  // listing that had just dropped below the threshold.
  const snapshot = await pool.connect();
  let rows: Record<string, unknown>[];
  try {
    await snapshot.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    if (!(await listingPublishes(snapshot, claim.rows[0].recruiter_id))) {
      await snapshot.query('COMMIT');
      return { publishes: false, repliesPending: 0, reviews: [] };
    }
    ({ rows } = await snapshot.query(`WITH published AS (
      SELECT rev.id, date_trunc('quarter', rev.occurred_at) AS quarter
      FROM rr8_reviews rev
      JOIN rr8_slots s ON s.id = rev.slot_id AND s.current_review_id = rev.id
      JOIN recruiters r ON r.id = s.recruiter_id AND r.public_slug = $1
      WHERE rev.status = 'approved'
        AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
    ), quarter_sizes AS (
      SELECT quarter, count(*)::int AS row_count FROM published GROUP BY quarter
    )
    SELECT rev.id::int AS review_id,
      CASE WHEN qs.row_count >= 5
        THEN COALESCE(to_char(p.quarter, '"Q"Q YYYY'), 'Undated')
        ELSE 'Other quarters' END AS quarter,
      COALESCE(json_agg(json_build_object(
        'replyId', rep.id::int, 'kind', rep.kind, 'status', rep.status, 'createdAt', to_char(rep.created_at, 'YYYY-MM-DD')
      ) ORDER BY rep.id) FILTER (WHERE rep.id IS NOT NULL), '[]') AS replies
    FROM published p
    JOIN rr8_reviews rev ON rev.id = p.id
    JOIN quarter_sizes qs ON qs.quarter IS NOT DISTINCT FROM p.quarter
    LEFT JOIN rr8_replies rep ON rep.review_id = rev.id AND rep.author_id = $2
    GROUP BY rev.id, p.quarter, qs.row_count
    -- Rows are ordered by quarter, then review id — never by occurred_at (audit
    -- follow-up): event dates plus row alignment would let the subject match rows
    -- to their own placement records. Id order is submission order, which the
    -- subject cannot observe, and quarters are already on the rows as the handle.
    -- "Other quarters" rows sort last, by id, however recent they are.
    ORDER BY CASE WHEN qs.row_count >= 5 THEN p.quarter END DESC NULLS LAST, rev.id ASC
    LIMIT 20`, [slug, user.userId]));
    await snapshot.query('COMMIT');
  } catch (error) {
    await snapshot.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    snapshot.release();
  }
  // One stable opaque reference per rendered row; the panel never exposes the
  // review id (see replyTokens).
  const tokens = await replyTokens(rows.map(row => Number(row.review_id)));
  const reviews = rows.map(row => ({
    token: String(tokens.get(Number(row.review_id))),
    quarter: String(row.quarter),
    replies: (row.replies as unknown as OwnerReply[]).map(reply => ({
      replyId: Number(reply.replyId), kind: reply.kind,
      status: reply.status as OwnerReply['status'], createdAt: String(reply.createdAt),
    })),
  }));
  return { publishes: true, repliesPending: reviews.reduce((sum, review) => sum + review.replies.filter(reply => reply.status === 'pending').length, 0), reviews };
}

export type ModerationReplyRow = {
  replyId: number;
  kind: ReplyKind;
  status: 'pending' | 'approved' | 'hidden' | 'removed';
  authorName: string;
  listingName: string;
  listingSlug: string;
  reviewId: number;
  reviewStatus: string;
  reviewRating: number;
  createdAt: string;
};
// The owner-moderator's reply queue, newest first, with the parent review as context
// (a reply about a review the moderator later removed is dormant: it shows in the
// queue, but the parent status explains why nothing is public). Removed replies are
// excluded — the decision log keeps that history. The queue is internal, so unlike
// the owner panel it carries the parent review id.
export async function replyQueue(limit = 100): Promise<ModerationReplyRow[]> {
  const { rows } = await pool.query(`SELECT rep.id::int AS reply_id, rep.kind, rep.status, rep.created_at,
      COALESCE(p.display_name, 'user ' || rep.author_id::text) AS author_name,
      r.name AS listing_name, r.public_slug AS listing_slug,
      rev.id::int AS review_id, rev.status AS review_status, rev.rating::int AS review_rating
    FROM rr8_replies rep
    LEFT JOIN rr20_demo_profiles p ON p.user_id = rep.author_id
    JOIN rr8_reviews rev ON rev.id = rep.review_id
    JOIN rr8_slots s ON s.id = rev.slot_id
    JOIN recruiters r ON r.id = s.recruiter_id
    WHERE rep.status <> 'removed'
    ORDER BY rep.created_at DESC, rep.id DESC LIMIT $1`, [limit]);
  return rows.map(row => ({
    replyId: Number(row.reply_id), kind: row.kind as ReplyKind, status: row.status as ModerationReplyRow['status'],
    authorName: String(row.author_name), listingName: String(row.listing_name), listingSlug: String(row.listing_slug),
    reviewId: Number(row.review_id), reviewStatus: String(row.review_status), reviewRating: Number(row.review_rating),
    createdAt: new Date(String(row.created_at)).toISOString().slice(0, 10),
  }));
}
