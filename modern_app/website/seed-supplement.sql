-- RR-10 item 3: dimension-coverage supplement for the synthetic seed.
--
-- Cornelius Welch (public_slug F7BCFF75) is the owner's demo profile, but the legacy
-- conversion left most of the canonical categories below the five-distinct-
-- contributor threshold, so the profile rendered only one score. This adds
-- six new fixture personas — continuing the provisioner's Seed Reviewer numbering —
-- each with one pre-approved synthetic review covering all five categories, with
-- varied dates, ratings and outcomes so the aggregate stays an average. RR-26 cut
-- the categories to five (reviews/categories.json); expectation_management takes over
-- from the retired timeline_management, and the retired
-- candidate_understanding, fairness_inclusivity and feedback_quality are no
-- longer seeded.
--
-- It never touches the approved dump or the converted legacy rows: it runs as its own
-- provisioner step, once, after the conversion, and refuses a second run. Same shape
-- as the conversion itself: slots -> reviews -> current_review_id -> metrics ->
-- submissions (reviews/convert.sql), applied in one transaction (psql -1).

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE email_hmac LIKE 'rr10-supplement-%') THEN
    RAISE EXCEPTION 'the RR-10 seed supplement is already applied; refusing to apply twice';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM recruiters WHERE public_slug = 'F7BCFF75') THEN
    RAISE EXCEPTION 'the target recruiter F7BCFF75 is not in this database';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM rr8_conversion) THEN
    RAISE EXCEPTION 'the RR-10 seed supplement runs only after the legacy conversion';
  END IF;
END $$;

-- Six synthetic contributors. Deterministic identifiers (never a real Clerk id shape)
-- make a second run refuse instead of double-inserting.
CREATE TEMP TABLE rr10_supplement ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
  SELECT 'rr10-supplement-' || n, 'rr10-supplement-' || n, 'candidate', now(), now()
  FROM generate_series(1, 6) AS n
  RETURNING id, clerk_user_id
)
SELECT p.n, inserted.id::bigint AS contributor_id,
       target.recruiter_id,
       p.rating, p.em, p.jmq, p.pr, p.resp, p.rc,
       p.days_ago, p.outcome, p.would_recommend
FROM (VALUES
  (1, 4, 4, 4, 4, 5, 3, 12, 'hired', true),
  (2, 4, 5, 5, 5, 4, 4, 26, 'hired', true),
  (3, 3, 3, 3, 3, 4, 3, 41, 'still_interviewing', false),
  (4, 4, 4, 4, 4, 3, 4, 55, 'ghosted', false),
  (5, 5, 5, 5, 5, 4, 5, 71, 'declined_offer', true),
  (6, 4, 4, 4, 5, 4, 5, 88, 'hired', true)
) AS p(n, rating, em, jmq, pr, resp, rc, days_ago, outcome, would_recommend)
CROSS JOIN (SELECT id AS recruiter_id FROM recruiters WHERE public_slug = 'F7BCFF75') AS target
JOIN inserted ON inserted.clerk_user_id = 'rr10-supplement-' || p.n;

-- One slot per new contributor on the target recruiter (the RR-8 pair invariant).
INSERT INTO rr8_slots (recruiter_id, contributor_id)
SELECT recruiter_id, contributor_id FROM rr10_supplement;

INSERT INTO rr8_reviews (slot_id, rating, status, occurred_at, outcome, would_recommend)
SELECT s.id, p.rating, 'approved', (current_date - p.days_ago), p.outcome, p.would_recommend
FROM rr10_supplement p JOIN rr8_slots s
  ON s.recruiter_id = p.recruiter_id AND s.contributor_id = p.contributor_id;

UPDATE rr8_slots s SET current_review_id = r.id
FROM rr10_supplement p, rr8_reviews r
WHERE r.slot_id = s.id AND s.recruiter_id = p.recruiter_id AND s.contributor_id = p.contributor_id;

-- All five categories per review, spread from the per-persona column set.
INSERT INTO rr8_metrics (review_id, dimension, score)
SELECT r.id, d.dimension, d.score
FROM rr10_supplement p
JOIN rr8_slots s ON s.recruiter_id = p.recruiter_id AND s.contributor_id = p.contributor_id
JOIN rr8_reviews r ON r.id = s.current_review_id
CROSS JOIN LATERAL (VALUES
  ('expectation_management', p.em),
  ('job_match_quality', p.jmq),
  ('professionalism_respect', p.pr),
  ('responsiveness', p.resp),
  ('role_clarity', p.rc)) AS d(dimension, score);

-- Submission context with distinct dates, mirroring the conversion's shape.
INSERT INTO rr8_submissions (contributor_id, submitted_at)
SELECT contributor_id, (current_date - days_ago) + interval '9 hours' FROM rr10_supplement;

-- Display names for the new fixture personas, continuing the Seed Reviewer numbering,
-- marked as fixture so the account picker offers them (RR-10 item 1).
INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
SELECT contributor_id,
       'Seed Reviewer ' || lpad(((SELECT count(*) FROM users WHERE role = 'candidate') - 6 + n)::text, 2, '0'),
       true
FROM rr10_supplement;
