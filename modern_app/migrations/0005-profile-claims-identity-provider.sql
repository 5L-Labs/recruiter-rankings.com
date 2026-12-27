-- Verification badges distinguish how a listing's ownership was verified (RR-15
-- follow-up): a claim registered through a real Clerk sign-in carries the linked
-- identity provider (LinkedIn — the RR-7 registration invariant), while a claim
-- made through the demo sign-in path has none and rests on the moderator's
-- judgment alone. NULL (the only other value) also covers claims predating this
-- column: same trust basis as a demo claim, so the badge is honest either way.
--
-- profile_claims is owned by the legacy dump (db/schema.sql, applied by
-- scripts/db-setup.sh); its verification_method CHECK is frozen there, so the
-- provider rides an additive column instead of a new method value.
--
-- db/schema.sql carries the final shape for fresh installs; this file upgrades
-- databases seeded from an older snapshot. It reproduces the schema's shape
-- exactly (column type character varying, constraint named and written as in
-- db/schema.sql) so a migrated database is structurally identical to a fresh
-- one and verify-store fingerprints stay byte-comparable across both.
--
-- verify: SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'profile_claims' AND column_name = 'identity_provider')

ALTER TABLE profile_claims ADD COLUMN identity_provider character varying;
ALTER TABLE profile_claims ADD CONSTRAINT check_profile_claims_identity_provider
  CHECK (((identity_provider)::text IS NULL) OR ((identity_provider)::text = 'linkedin'::text));
