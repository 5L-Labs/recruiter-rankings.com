-- 0006 — rr9_cleanup_state: the throttle ledger for in-app retention cleanup (RR-23).
--
-- The retention cutoff used to run only on a submission or an owner queue read, so a
-- quiet site kept stale private text past the promised window; the cleanup CLI needs
-- something to invoke it, and the owner ruled out Render cron jobs (a paid service
-- type). The web service therefore runs the cleanup itself
-- (rr20-demo/cleanup-scheduler.ts): one attempt on boot, then hourly checks that run
-- the cutoff at most once per 6-hour window, guarded by an advisory try-lock so
-- concurrent instances never purge together. This single row records when the cleanup
-- last completed and how many requests that run purged; the manual CLI records its
-- runs the same way. The head schema (rr20-demo/rr9-schema.sql) includes the table.
-- The committed preview snapshot predates it (last regenerated before RR-15), so a
-- database seeded from that snapshot reaches it only through the migration steps in
-- docs/BACKUP-RESTORE.md §1 — baseline to record what the snapshot already carries,
-- then a plain migrate that applies the rest, this file included. A database whose
-- ledger is already partway up (the deployed preview, at 0001–0005) needs only the
-- plain migrate.
--
-- verify: SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'rr9_cleanup_state')

CREATE TABLE rr9_cleanup_state (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_completed_at timestamptz,
  last_purged int NOT NULL DEFAULT 0
);
