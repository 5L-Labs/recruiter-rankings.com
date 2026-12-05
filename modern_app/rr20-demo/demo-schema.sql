-- Display names for the synthetic sign-in demo. The legacy users table has no name column,
-- and reviewer identities are never public: only moderators see these names, in their queues.
CREATE TABLE rr20_demo_profiles (
  user_id bigint PRIMARY KEY REFERENCES users(id),
  display_name text NOT NULL
);
