-- 0001 — rr20_demo_profiles gains the fixture flag (RR-10 item 1).
--
-- Forward migration for databases seeded before a4680c9 ("Add fixed sign-in fixture,
-- firm rollup and review CTAs"), which is the state the deployed preview still runs:
-- its rr20_demo_profiles predates the column, so the account picker cannot hide
-- accounts created through the sign-up form. The head schema (rr20-demo/demo-schema.sql)
-- and every fresh snapshot already include the column; this file only upgrades
-- databases seeded from an older snapshot.
--
-- The fixture predicate is structural, not name-based: public sign-up always writes a
-- clerk_user_id (rr20-demo/session.ts registerDemoUser), while the seeded personas
-- come from the legacy conversion, whose users rows carry a NULL clerk_user_id. A
-- runtime account can therefore never be flagged, whatever display name it picks.
--
-- The verify line is for scripts/migrate.mjs --baseline only: it proves this
-- migration's effect (the fixture column) is already present on a database seeded
-- from a current snapshot, so baselining cannot silently skip a database that
-- still needs the real migration.
-- verify: SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'rr20_demo_profiles' AND column_name = 'fixture')

ALTER TABLE rr20_demo_profiles ADD COLUMN fixture boolean NOT NULL DEFAULT false;

UPDATE rr20_demo_profiles p
SET fixture = true
FROM users u
WHERE u.id = p.user_id AND u.clerk_user_id IS NULL;
