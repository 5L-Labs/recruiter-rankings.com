-- Disposable RR-8 candidate schema only; not a production migration.
CREATE TABLE rr8_slots (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recruiter_id bigint REFERENCES recruiters(id),
  company_id bigint REFERENCES companies(id),
  contributor_id bigint NOT NULL REFERENCES users(id),
  current_review_id bigint,
  CHECK (num_nonnulls(recruiter_id, company_id) = 1),
  UNIQUE (recruiter_id, contributor_id),
  UNIQUE (company_id, contributor_id)
);
CREATE TABLE rr8_submissions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contributor_id bigint NOT NULL REFERENCES users(id),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON rr8_submissions (contributor_id, submitted_at);
-- The quarantine and moderation paths filter slots by contributor (RR-19 demotion,
-- RR-22 audit finding): an index keeps those lookups off a sequential scan.
CREATE INDEX ON rr8_slots (contributor_id);
-- 4A (RR-33): the public aggregate surfaces join each slot's current review;
-- the index keeps that join off a sequential scan. The twin approved-reviews index
-- below is migration 0008's effect, present at schema head.
CREATE INDEX rr8_slots_current_review_id_idx ON rr8_slots (current_review_id);
CREATE TABLE rr8_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slot_id bigint NOT NULL REFERENCES rr8_slots(id),
  rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'removed')),
  UNIQUE (id, slot_id)
);
ALTER TABLE rr8_slots ADD CONSTRAINT rr8_current_review_fk
  FOREIGN KEY (current_review_id, id) REFERENCES rr8_reviews(id, slot_id)
  ON DELETE SET NULL (current_review_id);
-- 4A (RR-33): every eligibility filter starts from the approved current reviews;
-- a partial index over just those rows keeps the scan small at any store size.
CREATE INDEX rr8_reviews_approved_idx ON rr8_reviews (id) WHERE status = 'approved';
CREATE TABLE rr8_metrics (
  review_id bigint NOT NULL REFERENCES rr8_reviews(id) ON DELETE CASCADE,
  dimension text NOT NULL CHECK (dimension ~ '^[a-z_]+$'),
  score integer NOT NULL CHECK (score BETWEEN 1 AND 5),
  PRIMARY KEY (review_id, dimension)
);
CREATE TABLE rr8_moderation_decisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  review_id bigint NOT NULL,
  moderator_id bigint NOT NULL REFERENCES users(id),
  decision text NOT NULL CHECK (decision IN ('approve', 'remove')),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Store-level audit trail for moderation events that are not per-review decisions
-- (RR-19 quarantine/lift, RR-18 bulk import, RR-7 ownership claims).
CREATE TABLE rr8_audit_actions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  action text NOT NULL,
  actor_id bigint NOT NULL REFERENCES users(id),
  subject_type text NOT NULL,
  subject_id bigint NOT NULL,
  notes jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- RR-19 quarantine: every quarantine and lift stays recorded; at most one active row per user.
CREATE TABLE rr8_quarantines (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  quarantined_by bigint NOT NULL REFERENCES users(id),
  quarantined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lifted_at timestamptz,
  lifted_by bigint REFERENCES users(id)
);
CREATE UNIQUE INDEX rr8_quarantines_one_active ON rr8_quarantines (user_id) WHERE lifted_at IS NULL;
-- RR-18 bulk import batches: batch_hash makes re-uploading the same file a no-op.
CREATE TABLE rr8_import_batches (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_hash text NOT NULL UNIQUE,
  filename text,
  imported_by bigint NOT NULL REFERENCES users(id),
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  accepted_count integer NOT NULL,
  rejected_count integer NOT NULL
);
-- Submission context carried from the legacy store (RR-8), plus the batch a review came from.
ALTER TABLE rr8_reviews
  ADD COLUMN occurred_at date,
  ADD COLUMN outcome text CHECK (outcome IS NULL OR outcome IN ('hired', 'declined_offer', 'ghosted', 'still_interviewing')),
  ADD COLUMN would_recommend boolean,
  ADD COLUMN import_batch_id bigint REFERENCES rr8_import_batches(id);
-- RR-15 recruiter right-of-reply. A reply is attached to exactly one review so
-- moderators can judge it against the feedback it answers, but no public surface
-- ever anchors it to that review: individual reviews are never public (RR-8), so
-- the profile renders approved replies as the recruiter's own statement and shows
-- nothing per-review (reviews/replies.ts publishedReplies).
CREATE TABLE rr8_replies (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  review_id bigint NOT NULL REFERENCES rr8_reviews(id) ON DELETE CASCADE,
  author_id bigint NOT NULL REFERENCES users(id),
  -- No free text: exactly one of the three fixed response types (REPLY_KINDS in
  -- reviews/replies.ts). The store validates first; this CHECK is the backstop for
  -- direct writes — a database row can never carry anything a response type is not.
  kind text NOT NULL CHECK (kind IN ('mischaracterization', 'disagree', 'extenuating_circumstances')),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'hidden', 'removed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON rr8_replies (review_id);
CREATE INDEX ON rr8_replies (author_id);
CREATE INDEX ON rr8_replies (status);
-- One live (not removed) reply per author per review; removal frees the slot so an
-- owner can write a better response after a moderator removes the first.
CREATE UNIQUE INDEX rr8_replies_one_live_per_review
  ON rr8_replies (review_id, author_id) WHERE status <> 'removed';
-- Opaque form references for the owner reply panel (see replyTokens in
-- reviews/replies.ts): one stable random token per answerable review, resolved back to
-- the review inside the submission transaction. A reference, never a permission.
CREATE TABLE rr8_reply_tokens (
  review_id bigint PRIMARY KEY REFERENCES rr8_reviews(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE
);
-- Moderator decisions on replies. Mirrors rr8_moderation_decisions: the log row has
-- no FK on its subject so the history survives a reply hard-delete (the parent
-- review's permanent delete cascades the reply away; the decision log stays).
CREATE TABLE rr8_reply_decisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reply_id bigint NOT NULL,
  moderator_id bigint NOT NULL REFERENCES users(id),
  decision text NOT NULL CHECK (decision IN ('approve', 'hide', 'unhide', 'remove')),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON rr8_reply_decisions (reply_id);
