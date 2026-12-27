import type { Pool, PoolClient } from 'pg';
import pool from '../src/lib/db';
import { UserError } from '../src/lib/user-error';
import { DIMENSIONS } from './categories';

// Identity is a synthetic test seam, not an authentication mechanism.
export type Actor = { userId: number; role: 'candidate' | 'moderator' };
// Structured submission context carried over from the legacy store (RR-8).
export const OUTCOMES = ['hired', 'declined_offer', 'ghosted', 'still_interviewing'] as const;
// The category list (reviews/categories.json, RR-26) is the single source of truth:
// the store accepts only categories on that list.
export { DIMENSIONS };
export type Rating = {
  rating: number;
  dimensions: Record<string, number>;
  occurredAt?: string;
  outcome?: string;
  wouldRecommend?: boolean;
};
type Target = { kind: 'recruiter' | 'firm'; id: number };
export type { Target };
export const SUBMISSION_LIMIT = 10;

export function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function validate(input: Rating) {
  const entries = Object.entries(input.dimensions);
  if (!entries.length || ![input.rating, ...entries.map(([, v]) => v)].every(v => Number.isInteger(v) && v >= 1 && v <= 5) ||
      entries.some(([name]) => !DIMENSIONS.includes(name))) throw new UserError('Invalid rating');
  if (input.occurredAt !== undefined && !validDate(input.occurredAt)) throw new UserError('Invalid occurred date');
  if (input.outcome !== undefined && !(OUTCOMES as readonly string[]).includes(input.outcome)) throw new UserError('Invalid outcome');
  if (input.wouldRecommend !== undefined && typeof input.wouldRecommend !== 'boolean') throw new UserError('Invalid would-recommend');
}
export async function transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}
export async function quarantined(client: PoolClient, userId: number) {
  const result = await client.query('SELECT 1 FROM rr8_quarantines WHERE user_id = $1 AND lifted_at IS NULL', [userId]);
  return !!result.rowCount;
}
async function metrics(client: PoolClient, id: number, values: Record<string, number>) {
  for (const [dimension, value] of Object.entries(values))
    await client.query('INSERT INTO rr8_metrics (review_id, dimension, score) VALUES ($1, $2, $3)', [id, dimension, value]);
}

export async function submit(actor: Actor, recruiterId: number, input: Rating): Promise<number> {
  return submitTarget(actor, { kind: 'recruiter', id: recruiterId }, input);
}
export async function submitFirm(actor: Actor, companyId: number, input: Rating): Promise<number> {
  return submitTarget(actor, { kind: 'firm', id: companyId }, input);
}
async function submitTarget(actor: Actor, target: Target, input: Rating): Promise<number> {
  if (actor.role !== 'candidate') throw new UserError('Forbidden');
  return transaction(async client => {
    const user = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [actor.userId]);
    if (!user.rowCount) throw new UserError('Not found');
    if (await quarantined(client, actor.userId)) throw new UserError('Quarantined');
    return storeSubmission(client, actor.userId, target, input);
  });
}
// The one write path for a review: candidate submissions and the RR-18 bulk import
// both land here, so every review in the store follows identical invariants.
export async function storeSubmission(client: PoolClient, contributorId: number, target: Target, input: Rating, importBatchId?: number): Promise<number> {
  validate(input);
  const rate = await client.query(`SELECT count(*)::int AS count FROM rr8_submissions
    WHERE contributor_id = $1 AND submitted_at > clock_timestamp() - interval '24 hours'`, [contributorId]);
  if (rate.rows[0].count >= SUBMISSION_LIMIT) throw new UserError('Submission limit');
  const slot = await client.query(`INSERT INTO rr8_slots (recruiter_id, company_id, contributor_id) VALUES ($1, $2, $3)
    ON CONFLICT DO NOTHING RETURNING id`, [target.kind === 'recruiter' ? target.id : null, target.kind === 'firm' ? target.id : null, contributorId]);
  if (!slot.rowCount) throw new UserError('Duplicate');
  const review = await client.query(`INSERT INTO rr8_reviews (slot_id, rating, status, occurred_at, outcome, would_recommend, import_batch_id)
    VALUES ($1, $2, 'pending', $3, $4, $5, $6) RETURNING id`,
    [slot.rows[0].id, input.rating, input.occurredAt ?? null, input.outcome ?? null, input.wouldRecommend ?? null, importBatchId ?? null]);
  const id = Number(review.rows[0].id);
  await metrics(client, id, input.dimensions);
  await client.query('UPDATE rr8_slots SET current_review_id = $1 WHERE id = $2', [id, slot.rows[0].id]);
  await client.query('INSERT INTO rr8_submissions (contributor_id) VALUES ($1)', [contributorId]);
  return id;
}

async function lockCurrent(client: PoolClient, id: number) {
  const slot = await client.query(`SELECT s.id, s.contributor_id
    FROM rr8_slots s WHERE s.current_review_id = $1 FOR UPDATE OF s`, [id]);
  if (!slot.rowCount) return null;
  const review = await client.query('SELECT status FROM rr8_reviews WHERE id = $1 AND slot_id = $2', [id, slot.rows[0].id]);
  return review.rowCount ? { ...slot.rows[0], status: review.rows[0].status } : null;
}
export async function edit(actor: Actor, id: number, input: Rating): Promise<void> {
  validate(input);
  if (actor.role !== 'candidate') throw new UserError('Forbidden');
  await transaction(async client => {
    const current = await lockCurrent(client, id);
    if (!current || Number(current.contributor_id) !== actor.userId || current.status === 'removed') throw new UserError('Not found or forbidden');
    const updated = await client.query(`UPDATE rr8_reviews SET rating = $1, status = 'pending',
      occurred_at = COALESCE($3, occurred_at), outcome = COALESCE($4, outcome), would_recommend = COALESCE($5, would_recommend)
      WHERE id = $2 AND status IN ('pending', 'approved') RETURNING id`,
      [input.rating, id, input.occurredAt ?? null, input.outcome ?? null, input.wouldRecommend ?? null]);
    if (!updated.rowCount) throw new UserError('Not found or forbidden');
    await client.query('DELETE FROM rr8_metrics WHERE review_id = $1', [id]);
    await metrics(client, id, input.dimensions);
  });
  invalidatePublicAggregates();
}
export async function moderate(actor: Actor, id: number, action: 'approve' | 'remove'): Promise<void> {
  if (actor.role !== 'moderator') throw new UserError('Forbidden');
  if (action !== 'approve' && action !== 'remove') throw new UserError('Invalid action');
  await transaction(async client => {
    const current = await lockCurrent(client, id);
    if (!current || (action === 'approve' ? current.status !== 'pending' : !['pending', 'approved'].includes(current.status))) throw new UserError('Invalid transition or not found');
    const updated = await client.query('UPDATE rr8_reviews SET status = $1 WHERE id = $2 AND status = ANY($3::text[]) RETURNING id',
      [action === 'approve' ? 'approved' : 'removed', id, action === 'approve' ? ['pending'] : ['pending', 'approved']]);
    if (!updated.rowCount) throw new UserError('Invalid transition or not found');
    await client.query('INSERT INTO rr8_moderation_decisions (review_id, moderator_id, decision) VALUES ($1, $2, $3)',
      [id, actor.userId, action]);
  });
  invalidatePublicAggregates();
}
export async function permanentlyDelete(actor: Actor, id: number): Promise<void> {
  if (actor.role !== 'moderator') throw new UserError('Forbidden');
  await transaction(async client => {
    const current = await lockCurrent(client, id);
    if (!current) return;
    // RR-11 deletion replay: this audit row is the only record a hard delete leaves
    // behind (moderation decisions may not exist for the review, and the audit table
    // has no FK on its subject, so the tombstone survives the delete). Restore replay
    // reads it to delete the review again after a backup restore resurrects it.
    await client.query(`INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
      VALUES ('permanent_delete', $1, 'Review', $2, $3)`,
      [actor.userId, id, JSON.stringify({ slot_id: Number(current.id), contributor_id: Number(current.contributor_id) })]);
    await client.query('DELETE FROM rr8_reviews WHERE id = $1', [id]);
  });
  invalidatePublicAggregates();
}
// The publication gate every public surface of a recruiter listing shares: at
// least five distinct approved current contributors whose accounts are not
// actively quarantined — exactly the eligibility listing() applies to the
// aggregate. RR-15's reply surfaces follow the same gate: a reply (or a slot to
// write one) reveals that approved feedback about the listing exists, so neither
// may surface while the listing itself publishes nothing.
export async function listingPublishes(client: Pool | PoolClient, recruiterId: number): Promise<boolean> {
  const { rows } = await client.query(`SELECT COUNT(DISTINCT s.contributor_id)::int AS contributors
    FROM rr8_slots s
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    WHERE s.recruiter_id = $1 AND r.status = 'approved'
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)`,
    [recruiterId]);
  return rows[0].contributors >= 5;
}

export async function anonymousListing(slug: string) {
  return listing('recruiter', slug);
}

export async function anonymousFirmListing(companyId: number) {
  return listing('firm', companyId);
}

// The published aggregate: every category on the list, null where a category is below
// the five-distinct-contributor threshold. Nulls disclose nothing but "not enough
// reviews yet"; the suppressed averages never leave this function. count is the number
// of distinct approved contributors — the same people the threshold counts (RR-29).
export type PublishedAggregate = {
  count: number;
  average: number;
  dimensions: Record<string, number | null>;
};

async function listing(kind: Target['kind'], identifier: string | number) {
  const result = await pool.query(`WITH target AS (
    SELECT id, name, public_slug FROM recruiters WHERE $1 = 'recruiter' AND public_slug = $2::text
    UNION ALL
    SELECT id, name, NULL::varchar AS public_slug FROM companies WHERE $1 = 'firm' AND id::text = $2::text
  ), published_recruiter AS (
    -- Audit (RR-10 firm rollup): a firm rolls up only components that publish on
    -- their own — reviews of recruiters whose own profile clears the five-distinct-
    -- contributor threshold, and firm-direct reviews only when that group clears it
    -- alone. Otherwise subtracting a published recruiter from the firm total would
    -- recover a hidden sibling's exact overall and per-dimension scores.
    SELECT s.recruiter_id FROM rr8_slots s
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    WHERE r.status = 'approved' AND s.recruiter_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
    GROUP BY s.recruiter_id HAVING COUNT(DISTINCT s.contributor_id) >= 5
  ), published_direct AS (
    SELECT s.company_id FROM rr8_slots s
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    WHERE r.status = 'approved' AND s.company_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
    GROUP BY s.company_id HAVING COUNT(DISTINCT s.contributor_id) >= 5
  ), component_cells AS (
    -- Audit (RR-10 dimension cells): every dimension has its own threshold, so a
    -- published recruiter can still hide a single cell — too few of its reviewers
    -- scored that dimension. A firm's dimension cell may draw only on component
    -- cells that clear the five-distinct-contributor bar on their own; otherwise
    -- subtracting a sibling's published cell from the firm's would recover the
    -- hidden one, exactly, because scores are integers.
    SELECT s.recruiter_id, s.company_id, m.dimension
      FROM rr8_slots s
      JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
      JOIN rr8_metrics m ON m.review_id = r.id
      WHERE r.status = 'approved'
        AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
      GROUP BY s.recruiter_id, s.company_id, m.dimension
      HAVING COUNT(DISTINCT s.contributor_id) >= 5
  ), eligible AS (
    -- RR-10: a firm's aggregate rolls up the approved reviews of its recruiters, not
    -- just the rare reviews addressed to the firm directly. The threshold counts
    -- DISTINCT contributors everywhere: rows multiply when a few people review several
    -- recruiters of the same firm, but distinct people do not.
    SELECT r.id, r.rating, s.recruiter_id, s.company_id, s.contributor_id FROM rr8_slots s JOIN target t
      ON (($1 = 'recruiter' AND s.recruiter_id = t.id)
        OR ($1 = 'firm' AND (
            (s.company_id = t.id AND t.id IN (SELECT company_id FROM published_direct))
            OR (s.recruiter_id IN (SELECT rc.id FROM recruiters rc WHERE rc.company_id = t.id)
              AND s.recruiter_id IN (SELECT recruiter_id FROM published_recruiter)))))
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    WHERE r.status = 'approved'
      -- RR-19: an active quarantine removes every contribution of the quarantined account.
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
  ), overall AS (
    -- RR-29 (owner decision): the public "N reviews" is a count of distinct people,
    -- not rows. A firm's rollup holds one current review per person per recruiter plus
    -- any direct reviews, so raw rows overstate the crowd; a recruiter's slot invariant
    -- — one current review per contributor — makes the two counts identical there.
    SELECT COUNT(DISTINCT contributor_id)::int count, AVG(rating)::float average FROM eligible
  ), dimensions AS (SELECT m.dimension, AVG(m.score)::float average FROM rr8_metrics m
    JOIN eligible e ON e.id = m.review_id
    -- A firm's cell draws only on component cells that publish on their own (RR-10
    -- audit): each dimension carries its own threshold, so the overall fix alone
    -- would still let a hidden cell shift the firm average and be recovered by
    -- subtraction. A recruiter's own profile cell needs no such filter — it is the
    -- component.
    WHERE $1 = 'recruiter' OR EXISTS (SELECT 1 FROM component_cells c
      WHERE c.dimension = m.dimension
        AND ((e.recruiter_id IS NOT NULL AND c.recruiter_id = e.recruiter_id)
          OR (e.company_id IS NOT NULL AND c.company_id = e.company_id)))
    GROUP BY m.dimension HAVING COUNT(DISTINCT e.contributor_id) >= 5)
  SELECT t.id, t.name, t.public_slug, o.count, o.average,
    COALESCE((SELECT json_object_agg(dimension, average) FROM dimensions), '{}'::json) dimensions
  FROM target t CROSS JOIN overall o`, [kind, identifier]);
  const row = result.rows[0];
  if (!row) return null;
  const identity = kind === 'recruiter' ? { slug: row.public_slug, displayName: row.name } : { id: Number(row.id), displayName: row.name };
  return row.count >= 5
    ? { ...identity, count: row.count, average: row.average,
        dimensions: Object.fromEntries(DIMENSIONS.map(dimension => [dimension, row.dimensions[dimension] ?? null])) as PublishedAggregate['dimensions'] }
    : identity;
}

// 4A (RR-33): the directory, the firm rosters and the pickers all read the same
// two store-wide aggregations on every request, and each is one full pass over
// the current approved reviews. A short in-process memo keeps the hot public
// path from re-running them per page view. The pair is invalidated by every
// store path that can change what publishes — moderate, edit, permanentlyDelete
// (reviews.ts), quarantine and liftQuarantine (quarantine.ts; bulk approve
// inherits it through moderate) — so a moderator decision shows on the next
// read, not a minute later. The 60s TTL is the safety net for the one case no
// invalidation can cover: a second process (or an out-of-band SQL change)
// publishing without telling this one, which can lag public numbers by at most
// the window. resetDb drops it too (src/test/db.ts), so no test ever sees a
// previous test's aggregates.
const PUBLIC_AGGREGATE_CACHE_MS = 60_000;
let aggregateCache: { at: number; value: TargetAggregate[] } | null = null;
let traitCache: { at: number; value: Map<number, TopTrait> } | null = null;
// An in-flight read started before a publish-changing decision must never write
// its pre-decision result back into the memo after the invalidation — that
// would republish stale, even below-threshold, numbers for the full TTL (audit
// finding on 4A). invalidate() bumps this counter; a wrapper stores what it
// computed only if the counter did not move while its query ran. The caller
// still gets the value it asked for: it simply started before the decision landed.
let aggregateGeneration = 0;

// Drop the memoized public aggregations. Called after every store transaction
// that can change what publishes, and from the test suite's resetDb.
export function invalidatePublicAggregates(): void {
  aggregateCache = null;
  traitCache = null;
  aggregateGeneration += 1;
}

// RR-28: the strongest published category per recruiter, for the directory's top-trait
// chip. A trait may draw only on a category that publishes on its own — the same
// per-dimension five-distinct-approved-contributor threshold listing() applies to each
// cell — so the chip can never reveal a suppressed dimension or its average. Only
// categories on the canonical list can become a trait: legacy rows may still carry
// retired dimension names, and a retired name has no display label (RR-26). Averaging
// only runs on the same eligible rows every other public aggregate uses (approved,
// current, not quarantined), and ties resolve to the earlier category on the list so the
// pick is deterministic for a given dataset.
export type TopTrait = { dimension: string; average: number };
async function computePublishedTopTraits(): Promise<Map<number, TopTrait>> {
  const result = await pool.query(`SELECT s.recruiter_id::int AS recruiter_id, m.dimension, AVG(m.score)::float AS average
    FROM rr8_slots s
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    JOIN rr8_metrics m ON m.review_id = r.id
    WHERE r.status = 'approved' AND s.recruiter_id IS NOT NULL
      AND m.dimension = ANY($1::text[])
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
    GROUP BY s.recruiter_id, m.dimension
    HAVING COUNT(DISTINCT s.contributor_id) >= 5`, [DIMENSIONS]);
  const traits = new Map<number, TopTrait>();
  for (const row of result.rows as { recruiter_id: number; dimension: string; average: number }[]) {
    const current = traits.get(row.recruiter_id);
    // Highest average wins; an exact tie keeps the category that appears earlier on
    // the canonical list, so two equal cells never swap the chip between runs.
    if (!current || row.average > current.average
      || (row.average === current.average && DIMENSIONS.indexOf(row.dimension) < DIMENSIONS.indexOf(current.dimension)))
      traits.set(row.recruiter_id, { dimension: row.dimension, average: row.average });
  }
  return traits;
}

// The memoized public read of the trait map. Callers get a copy of the Map, so no
// consumer can reshape what the cache holds for the next reader.
export async function publishedTopTraits(): Promise<Map<number, TopTrait>> {
  if (traitCache && Date.now() - traitCache.at < PUBLIC_AGGREGATE_CACHE_MS) return new Map(traitCache.value);
  const seen = aggregateGeneration;
  const value = await computePublishedTopTraits();
  // Store only if no publish-changing decision landed while the query ran;
  // the caller still gets this value either way.
  if (seen === aggregateGeneration) traitCache = { at: Date.now(), value };
  return new Map(value);
}

// Public aggregates for every eligible target, used by directory, sitemap and JSON surfaces.
// Same eligibility as listing(): approved, current, not quarantined, at least 5 distinct
// contributors — and for firms, the same rollup over the firm's recruiters. count is the
// distinct-contributor number, so every public surface shows the same "N reviews" (RR-29).
export type TargetAggregate = { kind: 'recruiter' | 'firm'; id: number; count: number; average: number };
async function computeEligibleAggregates(): Promise<TargetAggregate[]> {
  const result = await pool.query(`WITH eligible AS (
    SELECT s.recruiter_id, s.company_id, s.contributor_id, r.rating FROM rr8_slots s
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    WHERE r.status = 'approved'
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
  ), published_recruiter AS (
    -- Audit (RR-10 firm rollup): only recruiters that publish their own aggregate —
    -- and firm-direct groups that publish alone — enter a firm rollup, so no hidden
    -- group can be recovered by subtracting published siblings from the firm total.
    SELECT e.recruiter_id FROM eligible e WHERE e.recruiter_id IS NOT NULL
    GROUP BY e.recruiter_id HAVING COUNT(DISTINCT e.contributor_id) >= 5
  ), published_direct AS (
    SELECT e.company_id FROM eligible e WHERE e.company_id IS NOT NULL
    GROUP BY e.company_id HAVING COUNT(DISTINCT e.contributor_id) >= 5
  ), firm_rollup AS (
    -- listing('firm') aggregates the firm's published recruiters plus its direct
    -- reviews when that group publishes alone; the directory card must show exactly
    -- the same number.
    SELECT firm_id, COUNT(DISTINCT contributor_id)::int AS count, AVG(rating)::float AS average FROM (
      SELECT e.company_id AS firm_id, e.contributor_id, e.rating FROM eligible e
        JOIN published_direct d ON d.company_id = e.company_id
      UNION ALL
      SELECT rc.company_id AS firm_id, e.contributor_id, e.rating FROM eligible e
        JOIN recruiters rc ON rc.id = e.recruiter_id
        JOIN published_recruiter p ON p.recruiter_id = e.recruiter_id
      WHERE rc.company_id IS NOT NULL
    ) rolled GROUP BY firm_id HAVING COUNT(DISTINCT contributor_id) >= 5
  )
  SELECT 'recruiter' AS kind, e.recruiter_id::int AS id, COUNT(DISTINCT e.contributor_id)::int AS count, AVG(e.rating)::float AS average
    FROM eligible e WHERE e.recruiter_id IS NOT NULL
    GROUP BY e.recruiter_id HAVING COUNT(DISTINCT e.contributor_id) >= 5
  UNION ALL
  SELECT 'firm' AS kind, f.firm_id::int AS id, f.count, f.average FROM firm_rollup f
  ORDER BY kind DESC, id`);
  return result.rows.map((row: { kind: string; id: number; count: number; average: number }) =>
    ({ kind: row.kind as TargetAggregate['kind'], id: Number(row.id), count: row.count, average: row.average }));
}

// The memoized public read every directory, roster, sitemap and JSON surface shares.
// Callers get a copy of the array, so sorting or growing it never reshapes what the
// cache holds for the next reader.
export async function eligibleAggregates(): Promise<TargetAggregate[]> {
  if (aggregateCache && Date.now() - aggregateCache.at < PUBLIC_AGGREGATE_CACHE_MS) return aggregateCache.value.slice();
  const seen = aggregateGeneration;
  const value = await computeEligibleAggregates();
  // Store only if no publish-changing decision landed while the query ran;
  // the caller still gets this value either way.
  if (seen === aggregateGeneration) aggregateCache = { at: Date.now(), value };
  return value.slice();
}
