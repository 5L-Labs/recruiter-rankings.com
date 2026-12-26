-- Opaque form references for the owner reply panel (RR-15 follow-up).
--
-- The panel never renders a review id (element ids stay positional), so each
-- answerable review gets one stable random token the reply form carries instead;
-- submitReply (reviews/replies.ts) resolves it back to the review inside the
-- submission transaction. A token is a reference, never a permission: submission
-- re-derives role, ownership, the approved-feedback rule and the publication
-- threshold from the database, so a leaked or guessed token grants nothing.
-- Tokens die with their review (ON DELETE CASCADE).
--
-- reviews/schema.sql carries the same DDL for fresh installs; this file upgrades
-- databases seeded from an older snapshot.
--
-- verify: SELECT to_regclass('public.rr8_reply_tokens') IS NOT NULL

CREATE TABLE rr8_reply_tokens (
  review_id bigint PRIMARY KEY REFERENCES rr8_reviews(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE
);
