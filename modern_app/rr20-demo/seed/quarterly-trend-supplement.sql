-- RR-10 quarterly-trend supplement for the synthetic seed.
--
-- Two owner demo targets get exactly the review history the trend needs:
--
--   Letty Kreiger (public_slug 654C7B3D, Deckow Inc) had no published reviews. Ten new
--   contributors — five in Q3 2026, five in Q4 2026 — give her and her firm two
--   publishing quarters with nothing hidden, so both series publish with values
--   (Q3 average 3.4, Q4 average 4.6 against her overall 4.0). Deckow's other
--   recruiters are all below the five-contributor threshold, so the firm's rollup is
--   Letty alone.
--
--   Mrs. Jerrod Schmeler (public_slug 0D990498, Yost-Emmerich) had two approved
--   reviews, both in Q1 2026. Five new Q3 2026 contributors make her overall publish
--   (7 contributors) with exactly one hidden group — the two-review Q1 2026 quarter —
--   so the subtraction rule withholds her whole series while her overall stays public.
--   Her firm then publishes its overall with an all-labels trend: the component's
--   suppressed series feeds nothing, and its two non-feeding quarters pool as two
--   hidden groups.
--
-- It never touches the approved dump or the converted legacy rows: it runs as its own
-- step, once, after the conversion, and refuses a second run. Same shape as the
-- conversion and the RR-10 dimension supplement (rr20-demo/seed-supplement.sql):
-- slots -> reviews -> current_review_id -> metrics -> submissions, applied in one
-- transaction (psql -1). Dates are absolute literals, not relative offsets, because
-- the quarter a review lands in is the whole point of this supplement. The new
-- contributors get no rr20_demo_profiles rows, so the sign-in persona picker never
-- offers them.
--
-- Deliberately not part of preview-seed.sql.gz: the snapshot stays the provisioner's
-- output, and this step re-applies after any preview-reseed reset.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE clerk_user_id LIKE 'rr10-trend-%') THEN
    RAISE EXCEPTION 'the RR-10 quarterly-trend supplement is already applied; refusing to apply twice';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM recruiters WHERE public_slug = '654C7B3D')
     OR NOT EXISTS (SELECT 1 FROM recruiters WHERE public_slug = '0D990498') THEN
    RAISE EXCEPTION 'the trend demo recruiters (654C7B3D, 0D990498) are not in this database';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM rr8_conversion) THEN
    RAISE EXCEPTION 'the RR-10 quarterly-trend supplement runs only after the legacy conversion';
  END IF;
END $$;

-- Fifteen synthetic contributors. Deterministic identifiers (never a real Clerk id
-- shape) make a second run refuse instead of double-inserting.
CREATE TEMP TABLE rr10_trend_supplement ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
  SELECT 'rr10-trend-' || n, 'rr10-trend-' || n, 'candidate', now(), now()
  FROM generate_series(1, 15) AS n
  RETURNING id, clerk_user_id
)
SELECT p.n, inserted.id::bigint AS contributor_id,
       target.id AS recruiter_id,
       p.rating, p.jmq, p.cu, p.fi, p.fbq, p.pr, p.resp, p.rc, p.tm,
       p.occurred_on, p.outcome, p.would_recommend
FROM (VALUES
  (1,  '654C7B3D', 3, 3, 4, 3, 2, 4, 3, 3, 4, DATE '2026-08-15', 'still_interviewing', false),
  (2,  '654C7B3D', 4, 4, 3, 4, 4, 5, 3, 4, 4, DATE '2026-08-16', 'hired', true),
  (3,  '654C7B3D', 3, 3, 3, 2, 3, 3, 4, 3, 2, DATE '2026-08-17', 'ghosted', false),
  (4,  '654C7B3D', 4, 4, 5, 4, 3, 4, 4, 5, 3, DATE '2026-08-18', 'hired', true),
  (5,  '654C7B3D', 3, 2, 3, 3, 4, 3, 3, 4, 3, DATE '2026-08-19', 'declined_offer', false),
  (6,  '654C7B3D', 5, 5, 5, 4, 5, 5, 4, 5, 5, DATE '2026-11-10', 'hired', true),
  (7,  '654C7B3D', 4, 4, 5, 4, 4, 5, 4, 4, 5, DATE '2026-11-11', 'hired', true),
  (8,  '654C7B3D', 5, 5, 4, 5, 5, 4, 5, 5, 4, DATE '2026-11-12', 'hired', true),
  (9,  '654C7B3D', 5, 4, 5, 5, 5, 5, 5, 4, 5, DATE '2026-11-13', 'hired', true),
  (10, '654C7B3D', 4, 5, 4, 4, 4, 4, 5, 5, 4, DATE '2026-11-14', 'declined_offer', true),
  (11, '0D990498', 2, 2, 3, 2, 2, 3, 2, 2, 3, DATE '2026-08-20', 'ghosted', false),
  (12, '0D990498', 3, 3, 2, 3, 3, 2, 3, 3, 2, DATE '2026-08-21', 'still_interviewing', false),
  (13, '0D990498', 2, 2, 2, 3, 2, 3, 2, 2, 3, DATE '2026-08-22', 'ghosted', false),
  (14, '0D990498', 2, 3, 2, 2, 3, 2, 3, 2, 2, DATE '2026-08-23', 'declined_offer', false),
  (15, '0D990498', 3, 3, 3, 2, 3, 3, 2, 3, 3, DATE '2026-08-24', 'still_interviewing', false)
) AS p(n, target_slug, rating, jmq, cu, fi, fbq, pr, resp, rc, tm, occurred_on, outcome, would_recommend)
JOIN recruiters target ON target.public_slug = p.target_slug
JOIN inserted ON inserted.clerk_user_id = 'rr10-trend-' || p.n;

-- One slot per new contributor on the target recruiter (the RR-8 pair invariant).
INSERT INTO rr8_slots (recruiter_id, contributor_id)
SELECT recruiter_id, contributor_id FROM rr10_trend_supplement;

INSERT INTO rr8_reviews (slot_id, rating, status, occurred_at, outcome, would_recommend)
SELECT s.id, p.rating, 'approved', p.occurred_on, p.outcome, p.would_recommend
FROM rr10_trend_supplement p JOIN rr8_slots s
  ON s.recruiter_id = p.recruiter_id AND s.contributor_id = p.contributor_id;

UPDATE rr8_slots s SET current_review_id = r.id
FROM rr10_trend_supplement p, rr8_reviews r
WHERE r.slot_id = s.id AND s.recruiter_id = p.recruiter_id AND s.contributor_id = p.contributor_id;

-- All eight canonical dimensions per review, spread from the per-persona column set.
INSERT INTO rr8_metrics (review_id, dimension, score)
SELECT r.id, d.dimension, d.score
FROM rr10_trend_supplement p
JOIN rr8_slots s ON s.recruiter_id = p.recruiter_id AND s.contributor_id = p.contributor_id
JOIN rr8_reviews r ON r.id = s.current_review_id
CROSS JOIN LATERAL (VALUES
  ('candidate_understanding', p.cu),
  ('fairness_inclusivity', p.fi),
  ('feedback_quality', p.fbq),
  ('job_match_quality', p.jmq),
  ('professionalism_respect', p.pr),
  ('responsiveness', p.resp),
  ('role_clarity', p.rc),
  ('timeline_management', p.tm)) AS d(dimension, score);

-- Submission context on the occurrence date, mirroring the conversion's shape.
INSERT INTO rr8_submissions (contributor_id, submitted_at)
SELECT contributor_id, occurred_on + interval '9 hours' FROM rr10_trend_supplement;
