import pool from '../src/lib/db';
import type { Target } from './reviews';

// RR-10 quarterly trends: how a published target's overall score moved quarter by
// quarter. Every cell is an aggregate over the same eligible reviews as listing(),
// so the trend lives beside it in the store and follows the same privacy standard:
// the five-distinct-approved-contributor threshold, applied once per quarter cell —
// a finer slice than the profile's own overall, so slicing can never re-identify a
// cohort that the overall already protects.
//
// Subtraction rule: the overall score is already public, so publishing quarter cells
// must not leave exactly one hidden group behind — otherwise overall minus the
// published quarters recovers that group's exact count and average. A hidden group is
// any quarter on the axis whose cell does not publish, plus the undated reviews,
// which feed the overall but belong to no quarter. The series publishes only when the
// overall publishes and the hidden groups number zero or at least two; with two or
// more, their pooled residual is ambiguous. With exactly one, the caller shows
// nothing and says so.

export type TrendCell = {
  label: string;
  contributors: number | null; // null: below the threshold in this quarter
  average: number | null;
};
export type QuarterlyTrend = { cells: TrendCell[] } | null;

export async function quarterlyTrend(kind: Target['kind'], identifier: string | number): Promise<QuarterlyTrend> {
  const result = await pool.query(`WITH target AS (
    SELECT id FROM recruiters WHERE $1 = 'recruiter' AND public_slug = $2::text
    UNION ALL
    SELECT id FROM companies WHERE $1 = 'firm' AND id::text = $2::text
  ), eligible AS (
    SELECT s.recruiter_id, s.company_id, s.contributor_id, r.rating, r.occurred_at FROM rr8_slots s
    JOIN rr8_reviews r ON r.id = s.current_review_id AND r.slot_id = s.id
    WHERE r.status = 'approved'
      -- RR-19: an active quarantine removes every contribution of the quarantined account.
      AND NOT EXISTS (SELECT 1 FROM rr8_quarantines q WHERE q.user_id = s.contributor_id AND q.lifted_at IS NULL)
  ), recruiter_state AS (
    SELECT recruiter_id,
      COUNT(DISTINCT contributor_id)::int AS contributors,
      COUNT(*) FILTER (WHERE occurred_at IS NULL)::int AS undated
    FROM eligible WHERE recruiter_id IS NOT NULL GROUP BY recruiter_id
  ), recruiter_quarter AS (
    SELECT recruiter_id, EXTRACT(year FROM occurred_at)::int AS year, EXTRACT(quarter FROM occurred_at)::int AS quarter,
      COUNT(DISTINCT contributor_id)::int AS contributors, AVG(rating)::float AS average
    FROM eligible WHERE recruiter_id IS NOT NULL AND occurred_at IS NOT NULL
    GROUP BY recruiter_id, EXTRACT(year FROM occurred_at), EXTRACT(quarter FROM occurred_at)
  ), recruiter_hidden AS (
    -- A recruiter's hidden groups: its below-threshold quarter cells, plus one group
    -- when any eligible review carries no date (it feeds the overall but no quarter).
    SELECT rs.recruiter_id,
      (SELECT COUNT(*)::int FROM recruiter_quarter rq
        WHERE rq.recruiter_id = rs.recruiter_id AND rq.contributors < 5)
        + (CASE WHEN rs.undated > 0 THEN 1 ELSE 0 END) AS hidden
    FROM recruiter_state rs
  ), recruiter_series AS (
    -- Audit (RR-10 subtraction): the series publishes only when the recruiter's own
    -- overall publishes and the hidden groups number zero or at least two. With
    -- exactly one hidden group, overall minus the published quarters would recover it.
    SELECT rs.recruiter_id, rs.contributors >= 5 AND (rh.hidden = 0 OR rh.hidden >= 2) AS shown
    FROM recruiter_state rs JOIN recruiter_hidden rh ON rh.recruiter_id = rs.recruiter_id
  ), recruiter_cell AS (
    -- Audit (RR-10 firm rollup): a firm quarter cell may draw only on a component
    -- cell that publishes on its own — five distinct contributors in that quarter AND
    -- a component whose whole series is shown. A suppressed component's cells feed
    -- nothing, or the firm cell minus its published siblings would recover the
    -- component's hidden quarter, and then the component's own overall would recover
    -- that quarter's cell.
    SELECT rq.recruiter_id, rq.year, rq.quarter, rs.shown AND rq.contributors >= 5 AS publishes
    FROM recruiter_quarter rq JOIN recruiter_series rs ON rs.recruiter_id = rq.recruiter_id
  ), direct_state AS (
    SELECT company_id, COUNT(DISTINCT contributor_id)::int AS contributors,
      COUNT(*) FILTER (WHERE occurred_at IS NULL)::int AS undated
    FROM eligible WHERE company_id IS NOT NULL GROUP BY company_id
  ), direct_quarter AS (
    SELECT company_id, EXTRACT(year FROM occurred_at)::int AS year, EXTRACT(quarter FROM occurred_at)::int AS quarter,
      COUNT(DISTINCT contributor_id)::int AS contributors
    FROM eligible WHERE company_id IS NOT NULL AND occurred_at IS NOT NULL
    GROUP BY company_id, EXTRACT(year FROM occurred_at), EXTRACT(quarter FROM occurred_at)
  ), direct_cell AS (
    -- A firm's direct-review group has no profile of its own; it enters the rollup at
    -- all only when it clears the threshold alone (RR-10 firm rollup), and then each
    -- of its quarter cells must clear the threshold again on its own.
    SELECT dq.company_id, dq.year, dq.quarter,
      ds.contributors >= 5 AND dq.contributors >= 5 AS publishes
    FROM direct_quarter dq JOIN direct_state ds ON ds.company_id = dq.company_id
  ), firm_base AS (
    -- The firm's rollup base, identical to listing('firm'): reviews of the firm's
    -- recruiters that publish on their own, plus the firm's direct reviews when that
    -- group publishes alone. Each review carries the component cell it would draw
    -- from; undated reviews match no cell and form the firm's undated group.
    SELECT e.contributor_id, e.rating, e.occurred_at,
      EXTRACT(year FROM e.occurred_at)::int AS year, EXTRACT(quarter FROM e.occurred_at)::int AS quarter,
      rc.recruiter_id, rc.publishes AS feeds
    FROM eligible e
    JOIN target t ON $1 = 'firm'
    JOIN recruiters r ON r.id = e.recruiter_id AND r.company_id = t.id
    JOIN recruiter_state rs ON rs.recruiter_id = e.recruiter_id AND rs.contributors >= 5
    LEFT JOIN recruiter_cell rc ON rc.recruiter_id = e.recruiter_id
      AND rc.year = EXTRACT(year FROM e.occurred_at)::int
      AND rc.quarter = EXTRACT(quarter FROM e.occurred_at)::int
    UNION ALL
    SELECT e.contributor_id, e.rating, e.occurred_at,
      EXTRACT(year FROM e.occurred_at)::int, EXTRACT(quarter FROM e.occurred_at)::int,
      NULL::bigint AS recruiter_id, dc.publishes AS feeds
    FROM eligible e
    JOIN target t ON $1 = 'firm'
    JOIN direct_state ds ON ds.company_id = t.id AND ds.contributors >= 5
    LEFT JOIN direct_cell dc ON dc.company_id = t.id
      AND dc.year = EXTRACT(year FROM e.occurred_at)::int
      AND dc.quarter = EXTRACT(quarter FROM e.occurred_at)::int
    WHERE e.company_id = t.id
  ), firm_quarter AS (
    SELECT year, quarter, COUNT(DISTINCT contributor_id)::int AS contributors, AVG(rating)::float AS average
    FROM firm_base WHERE feeds GROUP BY year, quarter
  ), firm_axis AS (
    SELECT DISTINCT year, quarter FROM firm_base WHERE occurred_at IS NOT NULL
  ), firm_hidden AS (
    -- A firm's hidden groups: every non-feeding component cell on its axis — a
    -- recruiter's below-threshold quarter, or any quarter of a component whose whole
    -- series is suppressed — plus the direct group's below-threshold quarters, plus
    -- the undated reviews as one group.
    SELECT
      (SELECT COUNT(*) FROM (
        SELECT DISTINCT recruiter_id, year, quarter FROM firm_base
        WHERE occurred_at IS NOT NULL AND recruiter_id IS NOT NULL AND NOT feeds) c)
      + (SELECT COUNT(*) FROM (
        SELECT DISTINCT year, quarter FROM firm_base
        WHERE occurred_at IS NOT NULL AND recruiter_id IS NULL AND NOT feeds) d)
      + (SELECT CASE WHEN EXISTS (SELECT 1 FROM firm_base WHERE occurred_at IS NULL)
        THEN 1 ELSE 0 END) AS hidden
  ), own_cells AS (
    SELECT rq.year, rq.quarter, rq.contributors, rq.average
    FROM recruiter_quarter rq JOIN target t ON $1 = 'recruiter' AND rq.recruiter_id = t.id
  ), cells AS (
    SELECT year, quarter, 'Q' || quarter::text || ' ' || year::text AS label,
      CASE WHEN contributors >= 5 THEN contributors END AS contributors,
      CASE WHEN contributors >= 5 THEN average END AS average
    FROM own_cells
    UNION ALL
    SELECT a.year, a.quarter, 'Q' || a.quarter::text || ' ' || a.year::text AS label,
      CASE WHEN q.contributors >= 5 THEN q.contributors END,
      CASE WHEN q.contributors >= 5 THEN q.average END
    FROM firm_axis a LEFT JOIN firm_quarter q ON q.year = a.year AND q.quarter = a.quarter
  ), state AS (
    SELECT CASE WHEN $1 = 'recruiter' THEN oo.contributors ELSE fo.contributors END AS contributors,
      CASE WHEN $1 = 'recruiter' THEN oh.hidden ELSE fh.hidden END AS hidden
    FROM (SELECT 1) x
    LEFT JOIN (SELECT rs.contributors FROM recruiter_state rs JOIN target t ON rs.recruiter_id = t.id) oo ON $1 = 'recruiter'
    LEFT JOIN (SELECT rh.hidden FROM recruiter_hidden rh JOIN target t ON rh.recruiter_id = t.id) oh ON $1 = 'recruiter'
    LEFT JOIN (SELECT COUNT(DISTINCT contributor_id)::int AS contributors FROM firm_base) fo ON $1 = 'firm'
    LEFT JOIN (SELECT hidden FROM firm_hidden) fh ON $1 = 'firm'
  )
  SELECT s.contributors >= 5 AND (s.hidden = 0 OR s.hidden >= 2) AS shown,
    COALESCE((SELECT json_agg(row_to_json(c) ORDER BY c.year, c.quarter) FROM cells c), '[]'::json) AS cells
  FROM state s`, [kind, String(identifier)]);
  const row = result.rows[0];
  if (!row || !row.shown) return null;
  return {
    cells: (row.cells as Array<{ label: string; contributors: number | null; average: number | null }>).map(cell => ({
      label: String(cell.label),
      contributors: cell.contributors === null || cell.contributors === undefined ? null : Number(cell.contributors),
      average: cell.average === null || cell.average === undefined ? null : Number(cell.average),
    })),
  };
}
