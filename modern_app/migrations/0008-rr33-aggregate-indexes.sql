-- 4A (RR-33): every public aggregate surface joins the current review through
-- rr8_slots.current_review_id and filters rr8_reviews by status, so the hot
-- directory/roster/profile paths scan those columns on every request. Two plain
-- indexes keep the joins and the approved filter off sequential scans as the
-- store grows; nothing about eligibility or thresholds changes here.
--
-- Each migration runs in its own transaction, so a plain CREATE INDEX is safe
-- (CREATE INDEX CONCURRENTLY cannot run inside one). IF NOT EXISTS makes a
-- re-run after a ledger-less partial state harmless.
--
-- verify: SELECT (SELECT count(*) FROM pg_indexes WHERE indexname = 'rr8_slots_current_review_id_idx') = 1 AND (SELECT count(*) FROM pg_indexes WHERE indexname = 'rr8_reviews_approved_idx') = 1

CREATE INDEX IF NOT EXISTS rr8_slots_current_review_id_idx ON rr8_slots (current_review_id);
CREATE INDEX IF NOT EXISTS rr8_reviews_approved_idx ON rr8_reviews (id) WHERE status = 'approved';
