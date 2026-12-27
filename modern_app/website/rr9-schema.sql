-- RR-9: private site feedback, correction and takedown intake. Disposable demo schema
-- only; not a production migration. Nothing in these tables is ever public: no public
-- page, API route, sitemap or aggregate reads them, and the only reader is the sole
-- owner moderator's queue. Private text (message, contact) lives only in
-- rr9_private_requests and is removed by purge; the event tables hold no content.
CREATE TABLE rr9_private_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('feedback', 'correction', 'takedown')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'rejected')),
  target_recruiter_id bigint REFERENCES recruiters(id),
  target_company_id bigint REFERENCES companies(id),
  CHECK (num_nonnulls(target_recruiter_id, target_company_id) <= 1),
  message text,
  contact text,
  submitted_by bigint REFERENCES users(id),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  resolved_by bigint REFERENCES users(id),
  purged_at timestamptz,
  purged_by bigint REFERENCES users(id),
  purge_reason text CHECK (purge_reason IN ('owner_delete', 'retention_cutoff') OR purge_reason IS NULL),
  -- A purge that left private text behind would break the deletion contract; the
  -- database enforces it, not just the application.
  CHECK (purged_at IS NULL OR (message IS NULL AND contact IS NULL))
);
CREATE INDEX ON rr9_private_requests (status, submitted_at);
-- Minimal non-content audit evidence: what happened, when, and who acted. There is
-- intentionally no notes or free-text column here, so no code path can copy private
-- text into the audit trail.
CREATE TABLE rr9_request_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id bigint NOT NULL REFERENCES rr9_private_requests(id),
  action text NOT NULL CHECK (action IN ('received', 'resolved', 'rejected', 'purged')),
  acted_by bigint REFERENCES users(id),
  acted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON rr9_request_events (request_id, id);
-- Coarse abuse limiter, same rolling-window shape as rr8_submissions: one row per
-- accepted intake, counted per bucket over the last 24 hours, deleted when older than
-- a day. The buckets are the Clerk-verified user id ('user:'), the demo account id
-- ('demo:') and, for anonymous senders, a keyed hash of the peer address ('anon:',
-- never the address itself, see website/peer.ts), plus a service-wide ceiling across
-- the 'anon:' and 'demo:' buckets. RR-33: demo sign-ups are counted here too, one row
-- per account under 'signup:' plus the sender hash (website/session.ts). Submitted values and
-- spoofable proxy headers are never identity, only limiter input.
CREATE TABLE rr9_intake_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON rr9_intake_events (bucket, created_at);
-- RR-23: the in-app cleanup throttle. One row (the CHECK pins the id) recording when
-- the retention cutoff last completed and how many requests that run purged. The web
-- service runs the cleanup itself on a throttle (website/cleanup-scheduler.ts)
-- because external schedulers and Render cron jobs are ruled out, and the manual CLI
-- records its run the same way. Timestamps and counts only: no content, nothing public.
CREATE TABLE rr9_cleanup_state (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_completed_at timestamptz,
  last_purged int NOT NULL DEFAULT 0
);
