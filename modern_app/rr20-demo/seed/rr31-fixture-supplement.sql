-- RR-31: deterministic fixture supplement for the synthetic seed.
--
-- Generated file: rr20-demo/seed/rr31-generate.mjs emits this exact SQL from its
-- fixed tables and fixed PRNG seed. Regenerate with 'node rr20-demo/seed/rr31-generate.mjs'
-- (byte-identical output); 'node rr20-demo/seed/rr31-generate.mjs --check' refuses
-- silently drifted output. Never edit this file by hand.
--
-- One self-contained fixture roster behind the firm 5L Labs (region APAC,
-- size bucket 'Small company'), all four recruiters region APAC:
--
--   * Nick Fang (slug 766A8689) — six approved reviews, every category
--     rated, so the whole profile publishes; an approved ownership claim with
--     no identity provider (the demo sign-in path), so the badge reads
--     Moderator Approved (No IDP);
--   * Tomas Zhang (slug 52A99B26) — five approved reviews rating
--     responsiveness only (two of them also rate professionalism_respect and
--     role_clarity), so only the overall and the responsiveness cell publish
--     and the profile folds the rest into the quiet not-shown-yet summary; a
--     LinkedIn-provider claim, so the badge reads Verified owner;
--   * Elena Bhatt (slug F34D2265) — three approved reviews: below the
--     five-distinct-contributor threshold everywhere, unclaimed, a quiet
--     profile on the same firm as its published siblings;
--   * Tomas Bhatt (slug 4394AE21) — unrated: one pending review and a
--     pending ownership claim, both from fixture personas, as the moderation
--     queue's actionable items.
--
-- Six reviewer personas continue the provisioner's numbering (Seed Reviewer
-- 39-44), fixture-flagged so the sign-in picker offers them; three owner
-- personas (recruiter role) hold the claims. Fifteen reviews total (fourteen
-- approved, one pending) and 46 structured metric rows; no
-- free text, no URLs, no real personal data anywhere.
--
-- Every date, score and timestamp is a fixed literal — the emitted SQL never
-- consults the clock — and the public slugs are sha256-derived from the names,
-- so regenerating never changes a listing's identity or address. Applied in
-- one transaction; refuses a second run, any database missing its base tables,
-- a store below the migration head (no profile_claims.identity_provider — 0005
-- — timeline_management rows still live, or a rr_schema_migrations ledger that
-- exists without 0007 recorded — 0007), one without a moderator to
-- attribute the claim approvals to, and one that already holds a Nick Fang
-- listing. It does NOT require the rr8_conversion
-- marker, so a bare rr8 + demo-schema database can apply it too. Deliberately
-- not part of preview-seed.sql.gz: the snapshot stays the provisioner's
-- output, and preview-seed.mjs applies this step at boot on both a fresh
-- snapshot load and an already-seeded database. The committed snapshot
-- predates migrations 0002-0007, so right after a fresh load (or a
-- preview-reseed.mjs reset) the store is below head and the boot step
-- (rr31-fixture.mjs) skips with a log naming the operator step — this
-- refusal included — until the runbook's baseline+migrate
-- (docs/BACKUP-RESTORE.md §1) brings the store to head; the fixture then
-- applies itself on the next boot.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE email_hmac LIKE 'rr31-supplement-%' OR email_hmac LIKE 'rr31-owner-%') THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement is already applied; refusing to apply twice';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['users', 'recruiters', 'companies', 'profile_claims',
      'rr8_slots', 'rr8_reviews', 'rr8_metrics', 'rr8_submissions', 'rr8_audit_actions',
      'rr20_demo_profiles', 'rr20_demo_owner_moderator']) AS t(name)
    WHERE to_regclass('public.' || t.name) IS NULL) THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs the base tables (legacy + rr8 store + demo tables)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'profile_claims' AND column_name = 'identity_provider') THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs migration 0005 (profile_claims.identity_provider); run scripts/migrate.mjs per docs/BACKUP-RESTORE.md first';
  END IF;
  IF EXISTS (SELECT 1 FROM rr8_metrics WHERE dimension = 'timeline_management') THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs migration 0007 (timeline_management rows are still live); run scripts/migrate.mjs per docs/BACKUP-RESTORE.md first';
  END IF;
  -- The data checks above cannot prove 0007 ran: a store paused at ledger 0006
  -- with its timeline rows deleted passes them, takes the fixture, and then
  -- bricks the migrate the runbook prescribes — 0007 would refuse the rows the
  -- fixture wrote. Wherever the migrate's own ledger exists it must agree, so
  -- read it too; a store with no ledger table at all keeps the data checks as
  -- its only witnesses. The ledger reference sits inside its own IF branch so
  -- a database without the table never plans it.
  IF EXISTS (SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'rr_schema_migrations') THEN
    IF NOT EXISTS (SELECT 1 FROM rr_schema_migrations WHERE name = '0007-rr26-expectation-management.sql') THEN
      RAISE EXCEPTION 'the RR-31 fixture supplement needs migration 0007 recorded in rr_schema_migrations; run scripts/migrate.mjs per docs/BACKUP-RESTORE.md first';
    END IF;
  END IF;
  IF COALESCE((SELECT m.user_id FROM rr20_demo_owner_moderator m LIMIT 1),
              (SELECT min(id) FROM users WHERE role = 'moderator')) IS NULL THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs a moderator to attribute its claim approvals to';
  END IF;
  IF EXISTS (SELECT 1 FROM recruiters WHERE lower(name) = 'nick fang') THEN
    RAISE EXCEPTION 'a Nick Fang listing already exists; the RR-31 fixture supplement refuses to add a second';
  END IF;
END $$;

-- The 5L Labs firm: create when missing (case-insensitive), and fill only NULL
-- region/size on a pre-existing one — never overwrite what a walkthrough set.
INSERT INTO companies (name, region, size_bucket, created_at, updated_at)
SELECT '5L Labs', 'APAC', 'Small company', '2026-09-15 09:00:00', '2026-09-15 09:00:00'
WHERE NOT EXISTS (SELECT 1 FROM companies WHERE lower(name) = '5l labs');
UPDATE companies SET region = COALESCE(region, 'APAC'),
    size_bucket = COALESCE(size_bucket, 'Small company'), updated_at = '2026-09-15 09:00:00'
WHERE lower(name) = '5l labs' AND (region IS NULL OR size_bucket IS NULL);

CREATE TEMP TABLE rr31_firm ON COMMIT DROP AS
SELECT id::bigint AS firm_id FROM companies WHERE lower(name) = '5l labs' LIMIT 1;

-- The four fixture recruiters, all APAC, at 5L Labs.
INSERT INTO recruiters (name, public_slug, company_id, region, created_at, updated_at)
SELECT t.name, t.slug, f.firm_id, 'APAC', '2026-09-15 09:00:00', '2026-09-15 09:00:00'
FROM (VALUES
  (1, 'Nick Fang', '766A8689'),
  (2, 'Tomas Zhang', '52A99B26'),
  (3, 'Elena Bhatt', 'F34D2265'),
  (4, 'Tomas Bhatt', '4394AE21')
) AS t(n, name, slug)
CROSS JOIN rr31_firm f;

CREATE TEMP TABLE rr31_recruiters ON COMMIT DROP AS
SELECT t.n, t.name, t.slug, r.id::bigint AS recruiter_id
FROM (VALUES
  (1, 'Nick Fang', '766A8689'),
  (2, 'Tomas Zhang', '52A99B26'),
  (3, 'Elena Bhatt', 'F34D2265'),
  (4, 'Tomas Bhatt', '4394AE21')
) AS t(n, name, slug)
JOIN recruiters r ON r.public_slug = t.slug;

-- Six reviewer personas (Seed Reviewer 39-44), fixture so the picker offers
-- them. Deterministic identifiers make a second run refuse, never double-insert.
CREATE TEMP TABLE rr31_reviewers ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
  SELECT 'rr31-supplement-' || n, 'rr31-supplement-' || n, 'candidate', '2026-09-15 09:00:00', '2026-09-15 09:00:00'
  FROM generate_series(1, 6) AS n
  RETURNING id, clerk_user_id
), profile AS (
  INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
  SELECT i.id, 'Seed Reviewer ' || lpad((38 + t.n)::text, 2, '0'), true
  FROM inserted i JOIN (VALUES (1), (2), (3), (4), (5), (6)) AS t(n)
    ON i.clerk_user_id = 'rr31-supplement-' || t.n
)
SELECT t.n, i.id::bigint AS contributor_id
FROM (VALUES (1), (2), (3), (4), (5), (6)) AS t(n)
JOIN inserted i ON i.clerk_user_id = 'rr31-supplement-' || t.n;

-- Three owner personas (recruiter role), one per claimable listing, named
-- after the listing they claim — the RR-15 owner-persona pattern.
CREATE TEMP TABLE rr31_personas ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
  SELECT 'rr31-owner-' || n, 'rr31-owner-' || n, 'recruiter', '2026-09-14 09:00:00', '2026-09-14 09:00:00'
  FROM generate_series(1, 3) AS n
  RETURNING id, clerk_user_id
), profile AS (
  INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
  SELECT i.id, t.display, true
  FROM inserted i JOIN (VALUES
  (1, 'Nick Fang'),
  (2, 'Tomas Zhang'),
  (3, 'Tomas Bhatt')
  ) AS t(n, display) ON i.clerk_user_id = 'rr31-owner-' || t.n
)
SELECT t.n, i.id::bigint AS persona_id, t.display
FROM (VALUES
  (1, 'Nick Fang'),
  (2, 'Tomas Zhang'),
  (3, 'Tomas Bhatt')
) AS t(n, display)
JOIN inserted i ON i.clerk_user_id = 'rr31-owner-' || t.n;

-- The ownership claims: two approved (one demo-path without a provider, one
-- with the LinkedIn provider of a real-Clerk registration) and one pending.
CREATE TEMP TABLE rr31_claims ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO profile_claims (recruiter_id, user_id, verification_method, identity_provider, verified_at, created_at, updated_at)
  SELECT rc.recruiter_id, p.persona_id, 'li', t.provider, t.verified_at, t.submitted_at, COALESCE(t.verified_at, t.submitted_at)
  FROM (VALUES
  (1, 1, NULL::varchar, '2026-10-01 09:00:00'::timestamp, '2026-09-28 09:00:00'::timestamp),
  (2, 2, 'linkedin', '2026-10-06 10:00:00'::timestamp, '2026-10-03 10:00:00'::timestamp),
  (3, 4, NULL::varchar, NULL::timestamp, '2026-12-21 09:00:00'::timestamp)
  ) AS t(n, target_n, provider, verified_at, submitted_at)
  JOIN rr31_personas p ON p.n = t.n
  JOIN rr31_recruiters rc ON rc.n = t.target_n
  RETURNING id, recruiter_id, user_id
)
SELECT t.n, c.id::bigint AS claim_id, c.recruiter_id::bigint AS recruiter_id, per.persona_id
FROM (VALUES
  (1, 1),
  (2, 2),
  (3, 4)
) AS t(n, target_n)
JOIN rr31_recruiters rc ON rc.n = t.target_n
JOIN rr31_personas per ON per.n = t.n
JOIN inserted c ON c.recruiter_id = rc.recruiter_id;

-- Approving a claim marks the listing verified, exactly like decideClaim.
UPDATE recruiters SET verified_at = '2026-10-01 09:00:00', updated_at = '2026-10-01 09:00:00'
WHERE public_slug = '766A8689';
UPDATE recruiters SET verified_at = '2026-10-06 10:00:00', updated_at = '2026-10-06 10:00:00'
WHERE public_slug = '52A99B26';

-- The audit trail in the exact shape claims.ts writes it: the claimant
-- registers (claim_submitted, with the listing's name and slug in the notes),
-- the moderator approves (claim_approved). The pending claim stops at
-- submitted — that is the queue's actionable state.
INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes, created_at)
SELECT 'claim_submitted', c.persona_id, 'ProfileClaim', c.claim_id,
  json_build_object('recruiterId', c.recruiter_id, 'name', rc.name, 'slug', rc.slug), t.audit_at
FROM rr31_claims c
JOIN rr31_recruiters rc ON rc.recruiter_id = c.recruiter_id
JOIN (VALUES
  (1, '2026-09-28 09:00:00+00'::timestamptz),
  (2, '2026-10-03 10:00:00+00'::timestamptz),
  (4, '2026-12-21 09:00:00+00'::timestamptz)
) AS t(target_n, audit_at) ON t.target_n = rc.n;

INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes, created_at)
SELECT 'claim_approved', COALESCE((SELECT m.user_id FROM rr20_demo_owner_moderator m LIMIT 1),
    (SELECT min(id) FROM users WHERE role = 'moderator')), 'ProfileClaim', c.claim_id,
  json_build_object('recruiterId', c.recruiter_id), t.audit_at
FROM rr31_claims c
JOIN rr31_recruiters rc ON rc.recruiter_id = c.recruiter_id
JOIN (VALUES
  (1, '2026-10-01 09:00:00+00'::timestamptz),
  (2, '2026-10-06 10:00:00+00'::timestamptz)
) AS t(target_n, audit_at) ON t.target_n = rc.n;

-- The review plan: fifteen structured reviews with fixed dates and scores
-- (fourteen approved, one pending). One row per (reviewer, target) pair.
CREATE TEMP TABLE rr31_plan ON COMMIT DROP AS
SELECT t.n, t.reviewer_n, t.target_n, t.rating, t.status, t.outcome, t.recommend, t.occurred_at, t.submitted_at
FROM (VALUES
  (1, 1, 1, 5, 'approved', 'hired', true, '2026-10-05'::date, '2026-10-05 09:00:00+00'::timestamptz),
  (2, 2, 1, 4, 'approved', 'hired', true, '2026-10-18'::date, '2026-10-18 09:00:00+00'::timestamptz),
  (3, 3, 1, 4, 'approved', 'still_interviewing', false, '2026-11-02'::date, '2026-11-02 09:00:00+00'::timestamptz),
  (4, 4, 1, 3, 'approved', 'ghosted', false, '2026-11-14'::date, '2026-11-14 09:00:00+00'::timestamptz),
  (5, 5, 1, 5, 'approved', 'hired', true, '2026-11-27'::date, '2026-11-27 09:00:00+00'::timestamptz),
  (6, 6, 1, 4, 'approved', 'declined_offer', true, '2026-12-08'::date, '2026-12-08 09:00:00+00'::timestamptz),
  (7, 1, 2, 5, 'approved', 'hired', true, '2026-11-03'::date, '2026-11-03 09:00:00+00'::timestamptz),
  (8, 2, 2, 4, 'approved', 'still_interviewing', false, '2026-11-12'::date, '2026-11-12 09:00:00+00'::timestamptz),
  (9, 3, 2, 5, 'approved', 'hired', true, '2026-11-20'::date, '2026-11-20 09:00:00+00'::timestamptz),
  (10, 4, 2, 4, 'approved', 'ghosted', false, '2026-12-02'::date, '2026-12-02 09:00:00+00'::timestamptz),
  (11, 5, 2, 4, 'approved', 'hired', true, '2026-12-15'::date, '2026-12-15 09:00:00+00'::timestamptz),
  (12, 4, 3, 4, 'approved', 'hired', true, '2026-12-04'::date, '2026-12-04 09:00:00+00'::timestamptz),
  (13, 5, 3, 3, 'approved', 'still_interviewing', false, '2026-12-11'::date, '2026-12-11 09:00:00+00'::timestamptz),
  (14, 6, 3, 5, 'approved', 'hired', true, '2026-12-18'::date, '2026-12-18 09:00:00+00'::timestamptz),
  (15, 6, 4, 4, 'pending', 'still_interviewing', false, '2026-12-20'::date, '2026-12-20 09:00:00+00'::timestamptz)
) AS t(n, reviewer_n, target_n, rating, status, outcome, recommend, occurred_at, submitted_at);

-- One slot per (reviewer, recruiter) pair — the RR-8 pair invariant.
INSERT INTO rr8_slots (recruiter_id, contributor_id)
SELECT DISTINCT rc.recruiter_id, rv.contributor_id
FROM rr31_plan p
JOIN rr31_recruiters rc ON rc.n = p.target_n
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n;

INSERT INTO rr8_reviews (slot_id, rating, status, occurred_at, outcome, would_recommend)
SELECT s.id, p.rating, p.status, p.occurred_at, p.outcome, p.recommend
FROM rr31_plan p
JOIN rr31_recruiters rc ON rc.n = p.target_n
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n
JOIN rr8_slots s ON s.recruiter_id = rc.recruiter_id AND s.contributor_id = rv.contributor_id;

-- Every slot points at its fixture review — approved or pending alike, exactly
-- the state submit() leaves behind.
UPDATE rr8_slots s SET current_review_id = r.id
FROM rr31_plan p, rr31_recruiters rc, rr31_reviewers rv, rr8_reviews r
WHERE rc.n = p.target_n AND rv.n = p.reviewer_n
  AND s.recruiter_id = rc.recruiter_id AND s.contributor_id = rv.contributor_id
  AND r.slot_id = s.id;

CREATE TEMP TABLE rr31_written ON COMMIT DROP AS
SELECT p.n, r.id::bigint AS review_id
FROM rr31_plan p
JOIN rr31_recruiters rc ON rc.n = p.target_n
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n
JOIN rr8_slots s ON s.recruiter_id = rc.recruiter_id AND s.contributor_id = rv.contributor_id
JOIN rr8_reviews r ON r.slot_id = s.id;

-- 46 structured metric rows; the per-dimension thresholds
-- follow from who rated what.
INSERT INTO rr8_metrics (review_id, dimension, score)
SELECT w.review_id, t.dimension, t.score
FROM rr31_written w
JOIN (VALUES
  (1, 'expectation_management', 5),
  (1, 'job_match_quality', 5),
  (1, 'professionalism_respect', 5),
  (1, 'responsiveness', 5),
  (1, 'role_clarity', 4),
  (2, 'expectation_management', 4),
  (2, 'job_match_quality', 4),
  (2, 'professionalism_respect', 5),
  (2, 'responsiveness', 5),
  (2, 'role_clarity', 4),
  (3, 'expectation_management', 4),
  (3, 'job_match_quality', 4),
  (3, 'professionalism_respect', 4),
  (3, 'responsiveness', 5),
  (3, 'role_clarity', 3),
  (4, 'expectation_management', 3),
  (4, 'job_match_quality', 4),
  (4, 'professionalism_respect', 4),
  (4, 'responsiveness', 4),
  (4, 'role_clarity', 3),
  (5, 'expectation_management', 5),
  (5, 'job_match_quality', 4),
  (5, 'professionalism_respect', 5),
  (5, 'responsiveness', 5),
  (5, 'role_clarity', 5),
  (6, 'expectation_management', 4),
  (6, 'job_match_quality', 5),
  (6, 'professionalism_respect', 4),
  (6, 'responsiveness', 5),
  (6, 'role_clarity', 4),
  (7, 'responsiveness', 5),
  (7, 'professionalism_respect', 5),
  (8, 'responsiveness', 4),
  (8, 'professionalism_respect', 4),
  (8, 'role_clarity', 4),
  (9, 'responsiveness', 5),
  (10, 'responsiveness', 4),
  (11, 'responsiveness', 5),
  (12, 'responsiveness', 4),
  (12, 'role_clarity', 3),
  (13, 'expectation_management', 3),
  (13, 'job_match_quality', 4),
  (14, 'professionalism_respect', 5),
  (14, 'role_clarity', 5),
  (15, 'responsiveness', 4),
  (15, 'role_clarity', 4)
) AS t(plan_n, dimension, score) ON t.plan_n = w.n;

-- Submission context: one row per review, its interaction day at 09:00 UTC.
INSERT INTO rr8_submissions (contributor_id, submitted_at)
SELECT rv.contributor_id, p.submitted_at
FROM rr31_plan p
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n;
