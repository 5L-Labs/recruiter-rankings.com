-- RR-15 recruiter right-of-reply: replies to approved feedback and their
-- moderation decisions.
--
-- Why replies reference exactly one review: moderation must judge a reply against
-- the feedback it answers, so the parent link is internal (never rendered: see
-- reviews/replies.ts publishedReplies — individual reviews are not public, so
-- approved replies render profile-level as the recruiter's own statement).
--
-- rr8_reply_decisions deliberately has no FK on reply_id, mirroring
-- rr8_moderation_decisions: the decision log must survive its subject. A
-- permanent delete of the parent review cascades the reply away (ON DELETE
-- CASCADE) while every decision ever made about it stays queryable.
--
-- reviews/schema.sql carries the same DDL for fresh installs (the snapshot there is
-- authoritative); this file only upgrades databases seeded from an older
-- snapshot.
--
-- The verify line is for scripts/migrate.mjs --baseline only: it proves this
-- migration's effect (the two reply tables) is already present on a database
-- seeded from a current snapshot, so baselining cannot silently skip a database
-- that still needs the real migration.
-- verify: SELECT to_regclass('public.rr8_replies') IS NOT NULL AND to_regclass('public.rr8_reply_decisions') IS NOT NULL

CREATE TABLE rr8_replies (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  review_id bigint NOT NULL REFERENCES rr8_reviews(id) ON DELETE CASCADE,
  author_id bigint NOT NULL REFERENCES users(id),
  body text NOT NULL,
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

CREATE TABLE rr8_reply_decisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reply_id bigint NOT NULL,
  moderator_id bigint NOT NULL REFERENCES users(id),
  decision text NOT NULL CHECK (decision IN ('approve', 'hide', 'unhide', 'remove')),
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON rr8_reply_decisions (reply_id);
