-- RR-15 follow-up: an owner response becomes one of three fixed types instead of
-- free text.
--
-- Why the free text goes: there is no public free text on this site at all (the
-- RR-20 charter), and a composed response could quote, echo or identify the
-- private experience it answers — one of three fixed labels cannot. The labels:
--   mischaracterization       — This mischaracterizes what happened
--   disagree                  — I disagree with this assessment
--   extenuating_circumstances — There were extenuating circumstances
-- (the public wording lives in reviews/replies.ts REPLY_KIND_LABELS).
--
-- The backfill covers exactly the six synthetic fixture bodies the seed supplement
-- wrote (website/seed/right-of-reply-supplement.sql); any other body refuses, so
-- no real response is ever silently relabeled. Databases with no replies (the
-- deployed preview among them) backfill zero rows and move on.
--
-- reviews/schema.sql carries the final shape for fresh installs; this file upgrades
-- databases seeded from an older snapshot.
--
-- verify: SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'rr8_replies' AND column_name = 'kind') AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'rr8_replies' AND column_name = 'body')

ALTER TABLE rr8_replies ADD COLUMN kind text;
UPDATE rr8_replies SET kind = CASE body
  WHEN 'Thank you for the detailed account. The timeline pressure on that search came from the client side, and we should have set clearer expectations up front. We now confirm every stage in writing before a first interview is scheduled.' THEN 'extenuating_circumstances'
  WHEN 'We appreciate the honest feedback. The communication gap you describe was ours to fix, and this account now has a named point of contact from the very first call.' THEN 'disagree'
  WHEN 'Fair points throughout. We have since rebuilt the intake process for this role family, and every shortlisted candidate now hears a decision within five business days of the final conversation.' THEN 'mischaracterization'
  WHEN 'Thank you for sharing this. The schedule you describe reflects the client''s final revision rather than our original plan, and we are reviewing how we notify candidates when a process changes mid-search.' THEN 'extenuating_circumstances'
  WHEN 'We read this differently: our records show three documented follow-ups in the same week. We are happy to walk any candidate through that timeline directly.' THEN 'disagree'
  WHEN 'This reads like it comes from one specific candidate on a shortlist we can name, and we would welcome a direct conversation about the details.' THEN 'mischaracterization'
  ELSE NULL
END;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM rr8_replies WHERE kind IS NULL) THEN
    RAISE EXCEPTION 'a reply body the kind backfill does not recognize is present; refusing to guess its response type';
  END IF;
END $$;
ALTER TABLE rr8_replies ALTER COLUMN kind SET NOT NULL;
ALTER TABLE rr8_replies ADD CONSTRAINT rr8_replies_kind_check
  CHECK (kind IN ('mischaracterization', 'disagree', 'extenuating_circumstances'));
ALTER TABLE rr8_replies DROP COLUMN body;
