-- Convert the legacy Rails-shaped synthetic snapshot (users, recruiters, companies,
-- interactions, experiences, review_metrics) into the RR-8 store.
-- Disposable RR-20 tooling, not a production migration. The runner replaces
-- __SOURCE_SHA256__ with the SHA-256 of the source dump and runs this file in a
-- single transaction (node-pg multi-statement query or `psql -1 -f`); a re-run
-- is refused once a conversion marker row exists.
DROP TABLE IF EXISTS rr8_kept;
CREATE TABLE IF NOT EXISTS rr8_conversion (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  source_sha256 character varying(64) NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  converted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  legacy_reviews integer NOT NULL,
  kept_reviews integer NOT NULL,
  deduped_reviews integer NOT NULL,
  approved_reviews integer NOT NULL,
  pending_reviews integer NOT NULL,
  metrics_kept integer NOT NULL
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM rr8_conversion) THEN
    RAISE EXCEPTION 'legacy data was already converted into the RR-8 store; refusing to convert again';
  END IF;
END $$;

-- One slot per contributor/recruiter pair (RR-8); for duplicated pairs keep the
-- latest experience. Seed rows can share created_at, so the higher id breaks ties.
CREATE TEMP TABLE rr8_kept ON COMMIT PRESERVE ROWS AS
SELECT DISTINCT ON (i.recruiter_id, i.target_id)
       i.recruiter_id, i.target_id, e.id AS experience_id, e.rating, e.status,
       i.occurred_at, e.outcome, e.would_recommend
FROM interactions i
JOIN experiences e ON e.interaction_id = i.id
ORDER BY i.recruiter_id, i.target_id, e.created_at DESC, e.id DESC;

INSERT INTO rr8_slots (recruiter_id, contributor_id)
SELECT recruiter_id, target_id FROM rr8_kept;

INSERT INTO rr8_reviews (slot_id, rating, status, occurred_at, outcome, would_recommend)
SELECT s.id, k.rating, k.status, k.occurred_at::date, k.outcome, k.would_recommend
FROM rr8_kept k JOIN rr8_slots s ON s.recruiter_id = k.recruiter_id AND s.contributor_id = k.target_id;

UPDATE rr8_slots s SET current_review_id = r.id FROM rr8_reviews r WHERE r.slot_id = s.id;

-- RR-36: legacy timeline_management is the category RR-26 renamed to
-- expectation_management (migration 0007); convert straight to the current key so a
-- fresh conversion never stores the retired name.
INSERT INTO rr8_metrics (review_id, dimension, score)
SELECT r.id, CASE m.dimension WHEN 'timeline_management' THEN 'expectation_management' ELSE m.dimension END, m.score
FROM rr8_kept k
JOIN rr8_slots s ON s.recruiter_id = k.recruiter_id AND s.contributor_id = k.target_id
JOIN rr8_reviews r ON r.slot_id = s.id
JOIN review_metrics m ON m.experience_id = k.experience_id;

-- Legacy free text (experiences.body) and job roles are deliberately not converted:
-- RR-20 ships no public free text and no role context.
INSERT INTO rr8_submissions (contributor_id, submitted_at)
SELECT target_id, created_at AT TIME ZONE 'UTC' FROM interactions;

INSERT INTO rr8_conversion (source_sha256, legacy_reviews, kept_reviews, deduped_reviews, approved_reviews, pending_reviews, metrics_kept)
SELECT '__SOURCE_SHA256__',
       (SELECT count(*) FROM experiences),
       (SELECT count(*) FROM rr8_kept),
       (SELECT count(*) FROM experiences) - (SELECT count(*) FROM rr8_kept),
       (SELECT count(*) FROM rr8_kept WHERE status = 'approved'),
       (SELECT count(*) FROM rr8_kept WHERE status = 'pending'),
       (SELECT count(*) FROM rr8_metrics);
