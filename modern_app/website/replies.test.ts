import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { publishedReplies, replyTokens, REPLY_KINDS } from '../reviews/replies';
import { SESSION_COOKIE, sessionValue } from './session';
import {
  signInAction, registerRecruiterAction, decideClaimAction, submitReviewAction,
  moderateReviewAction, submitReplyAction, moderateReplyAction,
} from './actions';
import { ownerReplyPanel, replyQueue } from './replies';
import { dashboardCounts } from './moderation';
import { publicRecruiterProfile } from './listings';
import { bannerCode } from './banners';

// RR-15 end-to-end suite at the app boundary: the cookie/action layer a visitor can
// reach, plus the two reads the pages render from. The store already owns the invariants
// (reviews/replies.test.ts); these tests prove the action wiring enforces the same rules and
// that the owner panel redacts contributor identity before it ever renders.

const { jar, Redirected, clerk, headerBag } = vi.hoisted(() => {
  class Redirected extends Error {
    constructor(public url: string) { super(url); }
  }
  return {
    jar: new Map<string, string>(),
    Redirected,
    clerk: {
      sessionUserId: null as string | null,
      sessionError: null as Error | null,
      user: {
        firstName: 'Jordan',
        lastName: 'Reviewer',
        username: null as string | null,
        externalAccounts: [{ provider: 'oauth_linkedin_oidc', verification: { status: 'verified' } }],
      },
      getUserError: null as Error | null,
    },
    headerBag: { 'x-forwarded-for': '203.0.113.5' } as Record<string, string>,
  };
});
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Redirected(url); },
  // Production's unstable_rethrow passes redirect control errors through catch
  // blocks; the mock mirrors that for the harness's Redirected errors.
  unstable_rethrow: (error: unknown) => { if (error instanceof Redirected) throw error; },
}));
vi.mock('@clerk/nextjs/server', () => ({
  auth: async () => {
    if (clerk.sessionError) throw clerk.sessionError;
    return { userId: clerk.sessionUserId, sessionId: clerk.sessionUserId ? 'sess_active' : null };
  },
  clerkClient: async () => ({
    users: {
      getUser: async () => {
        if (clerk.getUserError) throw clerk.getUserError;
        return clerk.user;
      },
    },
  }),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value); },
    delete: (name: string) => { jar.delete(name); },
  }),
  headers: async () => new Headers(headerBag),
}));

beforeAll(async () => {
  await dropTestTables(pool, { demo: true, rr9: true });
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  jar.clear();
  clerk.sessionUserId = null;
  Object.keys(headerBag).forEach(key => delete headerBag[key]);
  headerBag['x-forwarded-for'] = '203.0.113.5';
  process.env.RR20_DEMO_AUTH = 'enabled';
  process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
  process.env.RR20_DEMO_MODERATOR_TOKEN = 'owner-token-1';
  await resetDb();
  await pool.query('DELETE FROM rr9_intake_events');
});
afterAll(async () => { await pool.end(); });

const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.append(key, value);
  return data;
};
const cookie = (userId: number) => { jar.set(SESSION_COOKIE, sessionValue(userId)); };
async function redirected(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { if (error instanceof Redirected) return error.url; throw error; }
  throw new Error('expected a redirect');
}
const errorUrl = (path: string, message: string) => `${path}?error=${bannerCode(message)}`;

let moderatorCounter = 0;
// The owner marker is a single row per database (RR-22): reuse it once seeded.
async function seedOwnerModerator(): Promise<number> {
  const existing = await pool.query('SELECT user_id::int AS id FROM rr20_demo_owner_moderator LIMIT 1');
  if (existing.rowCount) return existing.rows[0].id;
  moderatorCounter += 1;
  const { rows } = await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
    VALUES ($1, $2, 'moderator', now(), now()) RETURNING id::int AS id`, [`mod-owner-${moderatorCounter}`, `hmod-owner-${moderatorCounter}`]);
  const id = rows[0].id;
  await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, $2)', [id, 'Owner Moderator']);
  await pool.query('INSERT INTO rr20_demo_owner_moderator (user_id) VALUES ($1)', [id]);
  return id;
}

let bareModeratorCounter = 0;
// A database moderator without the RR-22 owner marker: the same role row, no authority.
async function seedBareModerator(): Promise<number> {
  bareModeratorCounter += 1;
  const { rows } = await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
    VALUES ($1, $2, 'moderator', now(), now()) RETURNING id::int AS id`, [`mod-bare-${bareModeratorCounter}`, `hmod-bare-${bareModeratorCounter}`]);
  return rows[0].id;
}

// Demo sign-up is rate limited per sender (RR-33); each helper sign-up comes from its
// own address so a test can build a five-contributor listing.
let senderCounter = 0;
const freshSender = () => { senderCounter += 1; headerBag['x-forwarded-for'] = `198.51.100.${senderCounter % 250}`; };

type Listing = { slug: string; recruiterId: number; ownerId: number };
// Registers a recruiter account, lists them, and has the owner moderator verify the
// claim — the full RR-7 chain a real listing owner passes before RR-15 applies.
async function verifiedListing(name: string, firm: string): Promise<Listing> {
  freshSender();
  expect(await redirected(signInAction(form({ displayName: name, role: 'recruiter' })))).toBe('/');
  const { rows: ownerRows } = await pool.query(`SELECT id::int AS id FROM users WHERE role = 'recruiter' ORDER BY id DESC LIMIT 1`);
  const ownerId = ownerRows[0].id;
  const moderator = await seedOwnerModerator();
  cookie(ownerId);
  const url = await redirected(registerRecruiterAction(form({ name, region: 'US', firmName: firm, linkedinUrl: 'https://www.linkedin.com/in/synthetic-demo' })));
  const slug = url.match(/\/recruiter\/([0-9a-f]+)/)![1];
  const claim = await pool.query('SELECT id::int AS id FROM profile_claims ORDER BY id DESC LIMIT 1');
  // Claim decisions are owner-moderator-only (RR-22), so approve as that identity.
  cookie(moderator);
  await redirected(decideClaimAction(form({ claimId: String(claim.rows[0].id), decision: 'approve' })));
  jar.clear();
  const { rows: rec } = await pool.query('SELECT id::int AS id FROM recruiters WHERE public_slug = $1', [slug]);
  return { slug, recruiterId: rec[0].id, ownerId };
}

async function approvedReview(listing: Listing, reviewerName: string, occurredAt = '2026-11-04'): Promise<number> {
  const moderator = await seedOwnerModerator();
  freshSender();
  expect(await redirected(signInAction(form({ displayName: reviewerName, role: 'reviewer' })))).toBe('/');
  await redirected(submitReviewAction(form({
    kind: 'recruiter', key: listing.slug, targetId: String(listing.recruiterId), rating: '4',
    dimension_responsiveness: '4', dimension_role_clarity: '5', occurredAt, outcome: 'ghosted', wouldRecommend: 'no',
  })));
  const review = await pool.query(`SELECT r.id::int AS id FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id
    WHERE s.recruiter_id = $1 ORDER BY r.id DESC LIMIT 1`, [listing.recruiterId]);
  cookie(moderator);
  await redirected(moderateReviewAction(form({ reviewId: String(review.rows[0].id), decision: 'approve' })));
  jar.clear();
  return review.rows[0].id;
}

// The reply surfaces sit behind the publication threshold (listingPublishes), so
// a permitted reply needs five distinct approved contributors first.
async function publishListing(listing: Listing, count = 5): Promise<number[]> {
  const reviewIds: number[] = [];
  for (let i = 0; i < count; i++) reviewIds.push(await approvedReview(listing, `Riley Reviewer ${i + 1}`));
  return reviewIds;
}
// The opaque reference the owner panel renders for this review — exactly what the
// reply form would carry.
async function tokenFor(reviewId: number): Promise<string> {
  const token = (await replyTokens([reviewId])).get(reviewId);
  if (!token) throw new Error(`no reference ensured for review ${reviewId}`);
  return token;
}

describe('RR-15 right-of-reply at the app boundary', () => {
  it('reads the threshold and the rows from one snapshot (RR-36)', async () => {
    const listing = await verifiedListing('Quinn Owner', 'Quinn Talent Co');
    const [removed] = await publishListing(listing);   // exactly five: at the threshold
    // Park the row query until a removal has committed on another connection: with
    // two separate statements the panel would render four rows below the threshold.
    const original = pg.Client.prototype.query;
    let parked = false;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const sql = typeof args[0] === 'string' ? args[0] : '';
      if (!parked && sql.trimStart().startsWith('WITH published AS')) {
        parked = true;
        const side = new pg.Client({ connectionString: process.env.DATABASE_URL });
        return side.connect()
          .then(() => side.query(`UPDATE rr8_reviews SET status = 'removed' WHERE id = $1`, [removed]))
          .finally(() => side.end())
          .then(() => (original as (...a: unknown[]) => unknown).apply(this, args));
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original);
    try {
      const panel = await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug);
      expect(parked).toBe(true);
      expect(panel).toMatchObject({ publishes: true });
      expect(panel!.reviews).toHaveLength(5);
    } finally {
      spy.mockRestore();
    }
    // The next read sees the removal and shows nothing.
    expect(await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug))
      .toEqual({ publishes: false, repliesPending: 0, reviews: [] });
  });

  it('walks the whole flow: owner replies, moderation publishes, hide and unhide count', async () => {
    const listing = await verifiedListing('Quinn Owner', 'Quinn Talent Co');
    await publishListing(listing);
    const reviewId = await approvedReview(listing, 'Riley Reviewer');   // the sixth: the one the owner answers
    const path = `/recruiter/${listing.slug}`;

    // The verified owner answers with one of the three fixed types; the reviewer
    // identity never reaches the owner panel.
    cookie(listing.ownerId);
    expect(await redirected(submitReplyAction(form({ token: await tokenFor(reviewId), slug: listing.slug, kind: 'disagree' }))))
      .toBe(`${path}?replied=1`);
    expect(await publishedReplies(listing.slug)).toEqual([]);
    const panel = await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug);
    expect(panel).toMatchObject({ publishes: true, repliesPending: 1 });
    expect(panel?.reviews).toHaveLength(6);
    // Each row is a quarter handle on published feedback, nothing finer: no rating,
    // no exact date, no outcome, no recommendation — any of those could identify
    // its contributor to the subject (audit finding; test four pins the key set).
    expect(panel!.reviews.every(review => /^Q[1-4] 20\d\d$/.test(review.quarter))).toBe(true);
    expect(new Set(panel!.reviews.map(review => review.quarter))).toEqual(new Set(['Q4 2026']));
    expect(JSON.stringify(panel)).not.toContain('Riley Reviewer');
    expect(panel!.reviews.every(review => !('contributorId' in review) && !('contributor_id' in review))).toBe(true);
    const reviewerId = Number((await pool.query(`SELECT id FROM users WHERE role = 'candidate' ORDER BY id DESC LIMIT 1`)).rows[0].id);
    expect(reviewerId).toBeGreaterThan(0);
    const queue = await replyQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ status: 'pending', listingSlug: listing.slug, authorName: 'Quinn Owner', kind: 'disagree' });
    expect(JSON.stringify(queue)).not.toContain('Riley Reviewer');

    // The owner moderator approves; the statement goes public profile-level.
    const moderator = await seedOwnerModerator();
    cookie(moderator);
    await redirected(moderateReplyAction(form({ replyId: String(queue[0].replyId), decision: 'approve' })));
    expect(await publishedReplies(listing.slug)).toHaveLength(1);
    expect(await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug)).toMatchObject({ publishes: true, repliesPending: 0 });

    // Hiding pulls the statement with a dashboard count; unhiding restores it.
    await redirected(moderateReplyAction(form({ replyId: String(queue[0].replyId), decision: 'hide' })));
    expect(await publishedReplies(listing.slug)).toEqual([]);
    expect((await dashboardCounts()).hiddenReplies).toBe(1);
    await redirected(moderateReplyAction(form({ replyId: String(queue[0].replyId), decision: 'unhide' })));
    expect(await publishedReplies(listing.slug)).toHaveLength(1);
    expect((await dashboardCounts()).hiddenReplies).toBe(0);

    // Removing the parent review stops the public statement; the panel follows the
    // review. The five baseline contributors keep the listing publishing, so this
    // is the parent link, not the threshold.
    await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'remove' })));
    expect(await publishedReplies(listing.slug)).toEqual([]);
    const after = await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug);
    expect(after).toMatchObject({ publishes: true, repliesPending: 0 });
    expect(after?.reviews).toHaveLength(5);
  });

  it('refuses replies from every identity but the verified owner of that listing', async () => {
    const listing = await verifiedListing('Quinn Owner', 'Quinn Talent Co');
    const other = await verifiedListing('Avery Rival', 'Rival Search');
    const baseline = await publishListing(listing);
    const reviewId = baseline[0];
    const path = `/recruiter/${listing.slug}`;

    // Signed out, wrong role, and unverified owners all stop at the action boundary.
    const token = await tokenFor(reviewId);
    expect(await redirected(submitReplyAction(form({ token, slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Sign in first'));
    const reviewer = Number((await pool.query(`SELECT id FROM users WHERE role = 'candidate' ORDER BY id DESC LIMIT 1`)).rows[0].id);
    cookie(reviewer);
    expect(await redirected(submitReplyAction(form({ token, slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Your account cannot do that'));
    const moderator = await seedOwnerModerator();
    cookie(moderator);
    expect(await redirected(submitReplyAction(form({ token, slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Your account cannot do that'));
    // A verified owner of a different listing cannot answer this one; an unverified
    // owner of this one (claim pending) cannot either.
    cookie(other.ownerId);
    expect(await redirected(submitReplyAction(form({ token, slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Forbidden'));
    await redirected(signInAction(form({ displayName: 'Sam Unverified', role: 'recruiter' })));
    await redirected(registerRecruiterAction(form({ name: 'Sam Unverified', region: 'US', firmName: 'Sam Co', linkedinUrl: 'https://www.linkedin.com/in/sam' })));
    const unverifiedOwner = Number((await pool.query(`SELECT id FROM users WHERE role = 'recruiter' ORDER BY id DESC LIMIT 1`)).rows[0].id);
    cookie(unverifiedOwner);
    expect(await redirected(submitReplyAction(form({ token, slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Forbidden'));

    // Only the owner moderator moderates responses: a bare database moderator is
    // refused, and so is the owner identity itself once its marker row is gone.
    const bare = await seedBareModerator();
    cookie(bare);
    expect(await redirected(moderateReplyAction(form({ replyId: '1', decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Only the owner can moderate'));
    cookie(moderator);
    await pool.query('DELETE FROM rr20_demo_owner_moderator');
    expect(await redirected(moderateReplyAction(form({ replyId: '1', decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Only the owner can moderate'));
    jar.clear();
    expect(await redirected(moderateReplyAction(form({ replyId: '1', decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Sign in first'));
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_replies')).rows[0].count).toBe(0);
  });

  it('takes only the three fixed response types through the action, and only with a valid reference', async () => {
    const listing = await verifiedListing('Quinn Owner', 'Quinn Talent Co');
    const baseline = await publishListing(listing);
    const path = `/recruiter/${listing.slug}`;
    cookie(listing.ownerId);
    // Each of the three fixed types is accepted, on its own row.
    for (let index = 0; index < REPLY_KINDS.length; index++)
      expect(await redirected(submitReplyAction(form({ token: await tokenFor(baseline[index]), slug: listing.slug, kind: REPLY_KINDS[index] }))))
        .toBe(`${path}?replied=1`);
    // Anything else refuses: wrong case, an impostor value, or none at all.
    const token = await tokenFor(baseline[3]);
    for (const bad of ['Disagree', 'flattery', ''])
      expect(await redirected(submitReplyAction(form({ token, slug: listing.slug, kind: bad }))))
        .toBe(errorUrl(path, 'Pick a response type'));
    // A missing or garbage reference never resolves.
    expect(await redirected(submitReplyAction(form({ slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Invalid response reference'));
    expect(await redirected(submitReplyAction(form({ token: 'not-a-reference', slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Invalid response reference'));
    // A valid reference to ANOTHER listing's feedback is forbidden for this owner.
    const other = await verifiedListing('Avery Rival', 'Rival Search');
    const otherReviews = await publishListing(other);
    cookie(listing.ownerId);
    expect(await redirected(submitReplyAction(form({ token: await tokenFor(otherReviews[0]), slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Forbidden'));
    // The three accepted responses round-trip: moderate them public and read them
    // back through the public surface as the fixed types, nothing else.
    const queue = await replyQueue();
    const moderator = await seedOwnerModerator();
    cookie(moderator);
    for (const row of queue)
      await redirected(moderateReplyAction(form({ replyId: String(row.replyId), decision: 'approve' })));
    expect((await publishedReplies(listing.slug)).map(reply => reply.kind).sort()).toEqual([...REPLY_KINDS].sort());
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_replies')).rows[0].count).toBe(3);
  });

  it('answers only the owner panel of the verified owner, never another session', async () => {
    const listing = await verifiedListing('Quinn Owner', 'Quinn Talent Co');
    const other = await verifiedListing('Avery Rival', 'Rival Search');
    await publishListing(listing);
    const ownerPanel = await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug);
    expect(ownerPanel?.publishes).toBe(true);
    expect(ownerPanel?.reviews).toHaveLength(5);
    // The audit finding, pinned: the owner's rows carry a quarter handle, the
    // owner's own replies, and an opaque form reference — and nothing that could
    // identify a contributor: no rating, exact date, outcome, recommendation,
    // dimension scores, or review id.
    expect(Object.keys(ownerPanel!.reviews[0]).sort()).toEqual(['quarter', 'replies', 'token']);
    expect(ownerPanel!.reviews.every(review => /^[A-Za-z0-9_-]{24}$/.test(review.token))).toBe(true);
    // Every other identity gets null: other verified owner, reviewer, moderator.
    expect(await ownerReplyPanel({ userId: other.ownerId, role: 'recruiter', displayName: 'Avery Rival' }, listing.slug)).toBeNull();
    const reviewer = Number((await pool.query(`SELECT id FROM users WHERE role = 'candidate' ORDER BY id DESC LIMIT 1`)).rows[0].id);
    expect(await ownerReplyPanel({ userId: reviewer, role: 'candidate', displayName: 'Riley Reviewer' }, listing.slug)).toBeNull();
    const moderator = await seedOwnerModerator();
    expect(await ownerReplyPanel({ userId: moderator, role: 'moderator', displayName: 'Owner Moderator' }, listing.slug)).toBeNull();
    // An unverified owner of a fresh listing sees nothing on their own panel either:
    // sign-in is not ownership until the moderator approves the claim.
    await redirected(signInAction(form({ displayName: 'Sam Unverified', role: 'recruiter' })));
    await redirected(registerRecruiterAction(form({ name: 'Sam Unverified', region: 'US', firmName: 'Sam Co', linkedinUrl: 'https://www.linkedin.com/in/sam' })));
    const unverified = Number((await pool.query(`SELECT user_id::int AS user_id FROM profile_claims WHERE verified_at IS NULL AND revoked_at IS NULL LIMIT 1`)).rows[0].user_id);
    const samSlug = String((await pool.query(`SELECT public_slug FROM recruiters r JOIN profile_claims c ON c.recruiter_id = r.id WHERE c.user_id = $1`, [unverified])).rows[0].public_slug);
    expect(await ownerReplyPanel({ userId: unverified, role: 'recruiter', displayName: 'Sam Unverified' }, samSlug)).toBeNull();
  });

  it('orders owner rows by quarter then id, folds small quarters into Other quarters, never by date (audit)', async () => {
    const listing = await verifiedListing('Quinn Owner', 'Quinn Talent Co');
    // Five Q4 reviews with event dates deliberately running against their
    // submission ids — under a date ordering the rows would come back 12-15,
    // 12-01, 11-20, 11-04, 10-10, which the subject could line up with their own
    // placement records; the audit follow-up pins id order instead. Then three
    // small quarters (two rows in Q2, one in Q1 2026, one in Q1 2027) whose labels
    // must fold into one Other-quarters bucket: a quarter with only a couple of reviews
    // narrows the candidate set enough to match a row to a placement record.
    const ids = [
      await approvedReview(listing, 'Riley Reviewer 1', '2026-11-04'),   // Q4 2026
      await approvedReview(listing, 'Riley Reviewer 2', '2026-12-15'),   // Q4 2026
      await approvedReview(listing, 'Riley Reviewer 3', '2026-11-20'),   // Q4 2026
      await approvedReview(listing, 'Riley Reviewer 4', '2026-10-10'),   // Q4 2026
      await approvedReview(listing, 'Riley Reviewer 5', '2026-12-01'),   // Q4 2026
      await approvedReview(listing, 'Riley Reviewer 6', '2026-05-01'),   // Q2 2026, small
      await approvedReview(listing, 'Riley Reviewer 7', '2026-02-10'),   // Q1 2026, small
      await approvedReview(listing, 'Riley Reviewer 8', '2026-05-20'),   // Q2 2026, small
      await approvedReview(listing, 'Riley Reviewer 9', '2027-01-15'),   // Q1 2027, small and newest
    ];
    const panel = await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug);
    expect(panel?.publishes).toBe(true);
    // Rows carry opaque references, so the order is pinned through the references
    // themselves: the labeled quarter first in submission (id) order — never
    // event-date order — then every small quarter as Other quarters, by id alone.
    const tokens = await replyTokens(ids);
    expect(panel!.reviews.map(review => review.token)).toEqual(ids.map(id => tokens.get(id)));
    expect(panel!.reviews.map(review => review.quarter)).toEqual([
      'Q4 2026', 'Q4 2026', 'Q4 2026', 'Q4 2026', 'Q4 2026', 'Other quarters', 'Other quarters', 'Other quarters', 'Other quarters',
    ]);
    // No small quarter's label leaks anywhere in the payload — and the newest
    // review (Q1 2027) sits at the very bottom, so recency leaks no more than
    // the label does.
    const payload = JSON.stringify(panel);
    expect(payload).not.toContain('Q2 2026');
    expect(payload).not.toContain('Q1 2026');
    expect(payload).not.toContain('Q1 2027');
  });

  it('shows the owner nothing below the publication threshold, and the store refuses replies there (audit)', async () => {
    const listing = await verifiedListing('Quinn Owner', 'Quinn Talent Co');
    const first = await approvedReview(listing, 'Riley Reviewer');
    await approvedReview(listing, 'Casey Reviewer');   // two distinct contributors: below threshold
    const path = `/recruiter/${listing.slug}`;
    // The public aggregate is hidden at two contributors, and the reply surfaces
    // follow it down: the store refuses a reply — a reply answers one review, so
    // accepting it would tell the subject which hidden feedback exists.
    expect((await publicRecruiterProfile(listing.slug))?.average).toBeUndefined();
    cookie(listing.ownerId);
    expect(await redirected(submitReplyAction(form({ token: await tokenFor(first), slug: listing.slug, kind: 'disagree' }))))
      .toBe(errorUrl(path, 'Reply slots open once your listing publishes'));
    // The panel still opens for the verified owner, but carries no feedback at
    // all: which reviews exist — let alone a date, outcome or score that would
    // identify who wrote them — is exactly what must not reach the subject.
    const panel = await ownerReplyPanel({ userId: listing.ownerId, role: 'recruiter', displayName: 'Quinn Owner' }, listing.slug);
    expect(panel).toEqual({ publishes: false, repliesPending: 0, reviews: [] });
  });
});
