-- Display names for the synthetic sign-in demo. The legacy users table has no name column,
-- and reviewer identities are never public: only moderators see these names, in their queues.
CREATE TABLE rr20_demo_profiles (
  user_id bigint PRIMARY KEY REFERENCES users(id),
  display_name text NOT NULL
);
-- RR-22: the one configured owner-moderator identity. Server-side only: public sign-in can
-- never create, select or name this row, and moderator authorization requires it. The demo
-- provisioner seeds exactly one row; the owner signs in with a separate owner token.
-- Exactly one row can ever exist: the boolean primary key makes the marker a
-- singleton, so the owner can never be ambiguous if two markers were inserted.
CREATE TABLE rr20_demo_owner_moderator (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  user_id bigint NOT NULL UNIQUE REFERENCES users(id)
);
