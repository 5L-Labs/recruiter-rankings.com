-- RR-15 right-of-reply supplement for the synthetic seed.
--
-- The owner's demo listing F7BCFF75 (Cornelius Welch) gets the full recruiter
-- response lifecycle in one step:
--
--   * a fixture owner persona of the same name, role recruiter, with a verified
--     (never revoked) ownership claim on the listing — the claim, not sign-in, is
--     what opens the owner's right-of-reply panel;
--   * six responses by that owner on six distinct approved reviews: three approved
--     (public on the profile), one pending (the moderation queue's actionable item
--     and the owner panel's pending count), one hidden (the dashboard's hidden
--     count, reversible to public), and one removed (gone from every public surface;
--     its decision history stays in the audit trail).
--
-- A response is one of the three fixed types (RR-15 follow-up): the owner picks
-- mischaracterization / disagree / extenuating_circumstances and the database
-- stores the label, never free text — so the seed mirrors the store exactly
-- (reviews/replies.ts REPLY_KINDS). The six rows use all three types.
--
-- The claim here deliberately carries no identity provider (identity_provider
-- NULL): it stands in for a claim approved on the moderator's judgment alone, so
-- the listing badges as Moderator Approved (No IDP) rather than LinkedIn-verified.
--
-- Decisions and audit rows mirror exactly what reviews/replies.ts moderateReply writes
-- (approve/hide/remove with notes {review_id, author_id}), so the demo database is
-- indistinguishable from one where a moderator really clicked through those states.
--
-- It never touches the approved dump or the converted legacy rows: it runs as its
-- own step, once, after the conversion, and refuses a second run. Same shape as the
-- RR-10 supplements (website/seed-supplement.sql, seed/quarterly-trend-supplement.sql):
-- data-modifying CTEs, one transaction (psql -1), deterministic clerk_user_id markers.
--
-- Deliberately not part of preview-seed.sql.gz: the snapshot stays the provisioner's
-- output, and this step re-applies after any preview-reseed reset.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE clerk_user_id LIKE 'rr15-replies-%') THEN
    RAISE EXCEPTION 'the RR-15 right-of-reply supplement is already applied; refusing to apply twice';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM recruiters WHERE public_slug = 'F7BCFF75') THEN
    RAISE EXCEPTION 'the right-of-reply demo recruiter (F7BCFF75) is not in this database';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM rr8_conversion) THEN
    RAISE EXCEPTION 'the RR-15 right-of-reply supplement runs only after the legacy conversion';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM rr20_demo_owner_moderator) THEN
    RAISE EXCEPTION 'the RR-15 right-of-reply supplement needs the seeded owner moderator';
  END IF;
  IF (SELECT count(*) FROM rr8_reviews rev
      JOIN rr8_slots s ON s.id = rev.slot_id AND s.current_review_id = rev.id
      JOIN recruiters r ON r.id = s.recruiter_id AND r.public_slug = 'F7BCFF75'
      WHERE rev.status = 'approved') < 6 THEN
    RAISE EXCEPTION 'F7BCFF75 has fewer than six approved reviews to answer';
  END IF;
END $$;

-- The verified owner persona, with the approved ownership claim that opens the
-- right of reply. Deterministic identifiers make a second run refuse. The claim
-- approval mirrors decideClaim exactly: the claim is verified AND the listing is
-- marked verified (recruiters.verified_at), with a claim_approved audit row.
CREATE TEMP TABLE rr15_owner ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
  VALUES ('rr15-replies-owner', 'rr15-replies-owner', 'recruiter', now(), now())
  RETURNING id
), profile AS (
  INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
  SELECT id, 'Cornelius Welch', true FROM inserted
)
SELECT id::bigint AS author_id FROM inserted;

WITH claim AS (
  INSERT INTO profile_claims (recruiter_id, user_id, verification_method, verified_at, created_at, updated_at)
  SELECT r.id, o.author_id, 'li', now() - interval '40 days', now() - interval '41 days', now() - interval '40 days'
  FROM rr15_owner o JOIN recruiters r ON r.public_slug = 'F7BCFF75'
  RETURNING id, recruiter_id
), verified AS (
  UPDATE recruiters SET verified_at = now() - interval '40 days', updated_at = now() - interval '40 days'
  WHERE id IN (SELECT recruiter_id FROM claim) AND verified_at IS NULL
)
INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes, created_at)
SELECT 'claim_approved', m.user_id, 'ProfileClaim', c.id, json_build_object('recruiterId', c.recruiter_id), now() - interval '40 days'
FROM claim c CROSS JOIN rr20_demo_owner_moderator m;

-- Six responses on the six oldest approved, slot-current reviews of the listing
-- (one live response per review per author is the store's pair invariant).
CREATE TEMP TABLE rr15_replies ON COMMIT DROP AS
WITH targets AS (
  SELECT rev.id AS review_id, row_number() OVER (ORDER BY rev.id) AS n
  FROM rr8_reviews rev
  JOIN rr8_slots s ON s.id = rev.slot_id AND s.current_review_id = rev.id
  JOIN recruiters r ON r.id = s.recruiter_id AND r.public_slug = 'F7BCFF75'
  WHERE rev.status = 'approved'
), inserted AS (
  INSERT INTO rr8_replies (review_id, author_id, kind, status, created_at)
  SELECT t.review_id, o.author_id, p.kind, p.status, now() - (p.days_ago * interval '1 day')
  FROM (VALUES
    (1, 21, 'approved', 'extenuating_circumstances'),
    (2, 18, 'approved', 'disagree'),
    (3, 12, 'approved', 'mischaracterization'),
    (4,  5, 'pending',  'extenuating_circumstances'),
    (5,  9, 'hidden',   'disagree'),
    (6, 30, 'removed',  'mischaracterization')
  ) AS p(n, days_ago, status, kind)
  JOIN targets t ON t.n = p.n
  CROSS JOIN rr15_owner o
  RETURNING id, review_id, author_id
)
SELECT t.n, i.id::bigint AS reply_id, i.review_id::int AS review_id, i.author_id::int AS author_id
FROM inserted i JOIN targets t ON t.review_id = i.review_id;

-- The decision history, as the owner moderator really clicked it: every response
-- except the pending one was approved first; the hidden and removed ones then took
-- a second decision. The pending one has no decision yet — that is the queue's
-- actionable state. Decisions land a day after the response and each further
-- decision one day later, so the history reads chronologically.
INSERT INTO rr8_reply_decisions (reply_id, moderator_id, decision, decided_at)
SELECT rep.reply_id, m.user_id, d.decision, now() - ((p.days_ago - d.step) * interval '1 day')
FROM rr15_replies rep
JOIN (VALUES (1, 1, 'approve'), (2, 1, 'approve'), (3, 1, 'approve'),
             (5, 1, 'approve'), (5, 2, 'hide'),
             (6, 1, 'approve'), (6, 2, 'remove')) AS d(n, step, decision) ON d.n = rep.n
JOIN (VALUES (1, 21), (2, 18), (3, 12), (4, 5), (5, 9), (6, 30)) AS p(n, days_ago) ON p.n = rep.n
CROSS JOIN rr20_demo_owner_moderator m;

-- The audit trail in the same shape moderateReply writes it.
INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes, created_at)
SELECT 'reply_' || d.decision, m.user_id, 'Reply', rep.reply_id,
       json_build_object('review_id', rep.review_id, 'author_id', rep.author_id),
       now() - ((p.days_ago - d.step) * interval '1 day')
FROM rr15_replies rep
JOIN (VALUES (1, 1, 'approve'), (2, 1, 'approve'), (3, 1, 'approve'),
             (5, 1, 'approve'), (5, 2, 'hide'),
             (6, 1, 'approve'), (6, 2, 'remove')) AS d(n, step, decision) ON d.n = rep.n
JOIN (VALUES (1, 21), (2, 18), (3, 12), (4, 5), (5, 9), (6, 30)) AS p(n, days_ago) ON p.n = rep.n
CROSS JOIN rr20_demo_owner_moderator m;
