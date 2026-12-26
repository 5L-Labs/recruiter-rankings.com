-- 0007 — RR-26: 'Timeline management' becomes 'Expectation management'.
--
-- The feedback categories were cut to five, read from one editable list
-- (reviews/categories.json): expectation_management, job_match_quality,
-- professionalism_respect, responsiveness, role_clarity. The old
-- timeline_management was renamed rather than dropped, so its history keeps
-- counting: every rr8_metrics row for it moves to the new key in place.
-- The three retired categories (candidate_understanding, fairness_inclusivity,
-- feedback_quality) are intentionally NOT touched — their rows stay in the
-- database but the store no longer accepts them and no public surface lists
-- them, so they can never be shown, accepted, or counted again.
--
-- A key collision IS possible on a database that took writes before this
-- commit: the old form accepted any dimension_* field and the old store any
-- snake_case key, so a crafted post could already store expectation_management
-- beside timeline_management on one review. The rename would then violate
-- rr8_metrics_pkey and roll back fail-closed, leaving the ledger at 0006. The
-- pre-check below turns that into a clear refusal instead: resolve the rows
-- first — keep the pre-existing timeline_management score — then re-run.
--
-- The head seed (website/seed-supplement.sql and the quarterly-trend
-- supplement) already writes expectation_management directly, and the
-- committed preview snapshot still carries timeline_management under its old
-- name, so a snapshot-seeded database reaches the five-key world only through
-- this migration.
--
-- verify: SELECT NOT EXISTS (SELECT 1 FROM rr8_metrics WHERE dimension = 'timeline_management')

DO $$
DECLARE collisions int;
BEGIN
  SELECT count(*) INTO collisions FROM rr8_metrics WHERE dimension = 'expectation_management';
  IF collisions > 0 THEN
    RAISE EXCEPTION 'rr8_metrics already holds % row(s) with dimension = ''expectation_management'': a crafted post could store it before RR-26, so the rename would collide on rr8_metrics_pkey. Resolve them first (keep the pre-existing timeline_management score), then re-run.', collisions;
  END IF;
END
$$;

UPDATE rr8_metrics SET dimension = 'expectation_management' WHERE dimension = 'timeline_management';
