#!/usr/bin/env node
// RR-31: deterministic fixture generator for the synthetic seed.
//
// Emits rr31-fixture-supplement.sql — one self-contained fixture roster behind
// the firm 5L Labs (region APAC, size 'Small company'):
//
//   * Nick Fang, the owner's recruiter — six approved reviews, every category
//     rated, so the whole profile publishes; an approved ownership claim with no
//     identity provider (the demo sign-in path), so the badge reads Moderator
//     Approved (No IDP);
//   * a chosen-category recruiter — five approved reviews rating responsiveness
//     only (two of them also rate professionalism_respect and role_clarity), so
//     only the overall and the responsiveness cell publish and the profile
//     folds the rest into the quiet not-shown-yet summary; a LinkedIn-provider
//     claim, so the badge reads Verified owner;
//   * a below-threshold recruiter — three approved reviews, unclaimed: a quiet
//     profile on the same firm, at a different threshold than its siblings;
//   * an unrated recruiter — one pending review and a pending ownership claim,
//     both from fixture personas, as the moderation queue's actionable items.
//
// Six reviewer personas continue the provisioner's numbering (Seed Reviewer
// 39-44); three owner personas (recruiter role) hold the claims. Fifteen
// reviews total (fourteen approved, one pending) and forty-six structured
// metric rows. No free text, no URLs, no real personal data anywhere.
//
// Determinism contract: the PRNG below is seeded with a fixed constant and the
// name pools are fixed, so the emitted SQL is byte-identical on every run; all
// dates and scores are literals, never wall-clock calls; the public slugs are
// sha256-derived from the names, so regenerating never changes a listing's
// identity or address. Run `node rr20-demo/seed/rr31-generate.mjs` to write
// the file, `--check` to refuse silently drifted output, and never edit the
// emitted file by hand.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const RR31_SEED = 0x31e5_1ab5;

// A fixed-seed PRNG (mulberry32): same seed, same pool order, same names.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Fictional name pools, deliberately unlike the legacy seed's Faker-style names.
const FIRST = ['Marisol', 'Dev', 'Priya', 'Tomas', 'Aiko', 'Greta', 'Ibrahim', 'Elena', 'Kwame', 'Sofia', 'Rune', 'Mei'];
const LAST = ['Okafor', 'Lindqvist', 'Bhatt', 'Moreau', 'Tanaka', 'Novak', 'Ferreira', 'Ivanov', 'Mensah', 'Costa', 'Halvorsen', 'Zhang'];
const NICK = 'Nick Fang';

// The three drawn recruiter names: deterministic for RR31_SEED, pairwise
// distinct, and never the owner's fixed name.
export function drawNames(count = 3) {
  const rand = mulberry32(RR31_SEED);
  const names = [];
  while (names.length < count) {
    const name = `${FIRST[Math.floor(rand() * FIRST.length)]} ${LAST[Math.floor(rand() * LAST.length)]}`;
    if (name !== NICK && !names.includes(name)) names.push(name);
  }
  return names;
}

// Hash-derived public slug: same shape as the legacy seed's 8-hex slugs, stable
// across regenerations and across databases.
export function slugFor(name) {
  return createHash('sha256').update(`rr31:recruiter:${name}`).digest('hex').slice(0, 8).toUpperCase();
}

export const FIRM = { name: '5L Labs', region: 'APAC', size: 'Small company' };

// The fixture recruiters, in roster order. Nick Fang is fixed; the other three
// names come from the seeded draw above.
export function fixtureRecruiters() {
  const [chosen, below, unrated] = drawNames(3);
  return [
    { n: 1, name: NICK, role: 'published' },
    { n: 2, name: chosen, role: 'chosen-category' },
    { n: 3, name: below, role: 'below-threshold' },
    { n: 4, name: unrated, role: 'unrated' },
  ];
}

// Short dimension keys, mapped to the canonical keys when emitting.
const DIMENSIONS = { em: 'expectation_management', jmq: 'job_match_quality', pr: 'professionalism_respect', resp: 'responsiveness', rc: 'role_clarity' };
const OUTCOMES = new Set(['hired', 'declined_offer', 'ghosted', 'still_interviewing']);

// The fifteen structured reviews. Fixed literals everywhere: reviewer (1-6 =
// Seed Reviewer 39-44), target (roster n), rating, status, outcome,
// recommendation, interaction date and the submission instant (same day 09:00
// UTC, mirroring the RR-10 supplement's submission offset).
export const REVIEWS = [
  // Nick Fang: six approved reviews, every category from every reviewer, so
  // the overall and all five cells publish on their own.
  { n: 1, reviewer: 1, target: 1, rating: 5, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-10-05', dims: { em: 5, jmq: 5, pr: 5, resp: 5, rc: 4 } },
  { n: 2, reviewer: 2, target: 1, rating: 4, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-10-18', dims: { em: 4, jmq: 4, pr: 5, resp: 5, rc: 4 } },
  { n: 3, reviewer: 3, target: 1, rating: 4, status: 'approved', outcome: 'still_interviewing', recommend: false, occurred: '2026-11-02', dims: { em: 4, jmq: 4, pr: 4, resp: 5, rc: 3 } },
  { n: 4, reviewer: 4, target: 1, rating: 3, status: 'approved', outcome: 'ghosted', recommend: false, occurred: '2026-11-14', dims: { em: 3, jmq: 4, pr: 4, resp: 4, rc: 3 } },
  { n: 5, reviewer: 5, target: 1, rating: 5, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-11-27', dims: { em: 5, jmq: 4, pr: 5, resp: 5, rc: 5 } },
  { n: 6, reviewer: 6, target: 1, rating: 4, status: 'approved', outcome: 'declined_offer', recommend: true, occurred: '2026-12-08', dims: { em: 4, jmq: 5, pr: 4, resp: 5, rc: 4 } },
  // The chosen-category recruiter: five approved reviews, responsiveness from
  // every reviewer (five distinct contributors, so the cell publishes);
  // professionalism_respect from two and role_clarity from one (both stay
  // below the threshold, so the profile folds them into the quiet summary).
  { n: 7, reviewer: 1, target: 2, rating: 5, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-11-03', dims: { resp: 5, pr: 5 } },
  { n: 8, reviewer: 2, target: 2, rating: 4, status: 'approved', outcome: 'still_interviewing', recommend: false, occurred: '2026-11-12', dims: { resp: 4, pr: 4, rc: 4 } },
  { n: 9, reviewer: 3, target: 2, rating: 5, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-11-20', dims: { resp: 5 } },
  { n: 10, reviewer: 4, target: 2, rating: 4, status: 'approved', outcome: 'ghosted', recommend: false, occurred: '2026-12-02', dims: { resp: 4 } },
  { n: 11, reviewer: 5, target: 2, rating: 4, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-12-15', dims: { resp: 5 } },
  // The below-threshold recruiter: three approved reviews — quiet everywhere,
  // a name-only profile on the same firm.
  { n: 12, reviewer: 4, target: 3, rating: 4, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-12-04', dims: { resp: 4, rc: 3 } },
  { n: 13, reviewer: 5, target: 3, rating: 3, status: 'approved', outcome: 'still_interviewing', recommend: false, occurred: '2026-12-11', dims: { em: 3, jmq: 4 } },
  { n: 14, reviewer: 6, target: 3, rating: 5, status: 'approved', outcome: 'hired', recommend: true, occurred: '2026-12-18', dims: { pr: 5, rc: 5 } },
  // The unrated recruiter: one pending review from a fixture reviewer — the
  // moderation queue's actionable item; nothing public yet.
  { n: 15, reviewer: 6, target: 4, rating: 4, status: 'pending', outcome: 'still_interviewing', recommend: false, occurred: '2026-12-20', dims: { resp: 4, rc: 4 } },
];

export const REVIEWER_DISPLAY_BASE = 38; // continues the provisioner's Seed Reviewer 01-38

// The three owner personas (recruiter role). The display name mirrors the
// listing it claims, exactly like the RR-15 owner persona pattern.
export const PERSONAS = [
  { n: 1, target: 1 }, // Nick Fang — approved claim, no identity provider
  { n: 2, target: 2 }, // chosen-category — approved claim, linkedin provider
  { n: 3, target: 4 }, // unrated — pending claim, the moderation queue item
];

// The ownership claims, mirroring claims.ts: registration writes
// claim_submitted; approval verifies the claim AND marks the listing verified,
// writing claim_approved. The LinkedIn provider models a registration that went
// through a real Clerk sign-in; NULL rests on the moderator's judgment alone.
export const CLAIMS = [
  { persona: 1, target: 1, approved: true, provider: null, verifiedAt: '2026-10-01 09:00:00', submittedAt: '2026-09-28 09:00:00' },
  { persona: 2, target: 2, approved: true, provider: 'linkedin', verifiedAt: '2026-10-06 10:00:00', submittedAt: '2026-10-03 10:00:00' },
  { persona: 3, target: 4, approved: false, provider: null, verifiedAt: null, submittedAt: '2026-12-21 09:00:00' },
];

const USER_CREATED = '2026-09-15 09:00:00';
const PERSONA_CREATED = '2026-09-14 09:00:00';
const FIRM_CREATED = '2026-09-15 09:00:00';

function validateFixture() {
  const recruiters = fixtureRecruiters();
  if (new Set(recruiters.map(r => r.name)).size !== recruiters.length) throw new Error('recruiter names must be pairwise distinct');
  const slugs = recruiters.map(r => slugFor(r.name));
  if (new Set(slugs).size !== slugs.length) throw new Error('recruiter slugs must be pairwise distinct');
  const pairs = new Set();
  for (const review of REVIEWS) {
    if (pairs.has(`${review.reviewer}:${review.target}`)) throw new Error(`duplicate (reviewer, target) pair on review ${review.n}`);
    pairs.add(`${review.reviewer}:${review.target}`);
    if (!Number.isInteger(review.rating) || review.rating < 1 || review.rating > 5) throw new Error(`review ${review.n}: rating out of range`);
    if (review.status !== 'approved' && review.status !== 'pending') throw new Error(`review ${review.n}: bad status`);
    if (!OUTCOMES.has(review.outcome)) throw new Error(`review ${review.n}: bad outcome`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(review.occurred)) throw new Error(`review ${review.n}: bad occurred date`);
    for (const [key, score] of Object.entries(review.dims))
      if (!(key in DIMENSIONS) || !Number.isInteger(score) || score < 1 || score > 5) throw new Error(`review ${review.n}: bad dimension ${key}`);
    if (review.reviewer < 1 || review.reviewer > 6) throw new Error(`review ${review.n}: reviewer out of range`);
    if (review.target < 1 || review.target > 4) throw new Error(`review ${review.n}: target out of range`);
  }
  if (REVIEWS.length !== 15 || REVIEWS.filter(r => r.status === 'pending').length !== 1)
    throw new Error('expected fifteen reviews, one pending');
  const personaTargets = new Set(PERSONAS.map(p => p.target));
  for (const claim of CLAIMS) {
    if (!personaTargets.has(claim.target)) throw new Error('claim without a persona');
    if (claim.provider !== null && claim.provider !== 'linkedin') throw new Error('bad identity provider');
    if (claim.approved !== (claim.verifiedAt !== null)) throw new Error('claim verification state is inconsistent');
  }
}

const q = (value) => `'${String(value).replace(/'/g, "''")}'`;

// Emit the supplement SQL. Pure given the fixed tables above and the committed
// category list (read for validation only): no wall-clock calls, no random
// values, byte-identical on every run.
export async function buildSupplementSql() {
  validateFixture();
  const categories = JSON.parse(await readFile(new URL('../../rr8/categories.json', import.meta.url), 'utf8'));
  const categoryKeys = new Set(categories.map(category => category.key));
  for (const key of Object.values(DIMENSIONS))
    if (!categoryKeys.has(key)) throw new Error(`the fixture rates ${key}, which is no longer on the category list`);

  const recruiters = fixtureRecruiters();
  const slugOf = (n) => slugFor(recruiters[n - 1].name);
  const nameOf = (n) => recruiters[n - 1].name;
  const reviewerRows = REVIEWS.map(review =>
    `  (${review.n}, ${review.reviewer}, ${review.target}, ${review.rating}, ${q(review.status)}, ${q(review.outcome)}, ${review.recommend}, ${q(review.occurred)}::date, ${q(`${review.occurred} 09:00:00+00`)}::timestamptz)`);
  const metricRows = REVIEWS.flatMap(review =>
    Object.entries(review.dims).map(([key, score]) => `  (${review.n}, ${q(DIMENSIONS[key])}, ${score})`));
  const personaRows = PERSONAS.map(persona => `  (${persona.n}, ${q(nameOf(persona.target))})`);
  const claimRows = CLAIMS.map(claim =>
    `  (${claim.persona}, ${claim.target}, ${claim.provider === null ? 'NULL::varchar' : q(claim.provider)}, ${claim.verifiedAt === null ? 'NULL::timestamp' : `${q(claim.verifiedAt)}::timestamp`}, ${q(claim.submittedAt)}::timestamp)`);
  const submittedAuditRows = CLAIMS.map(claim =>
    `  (${claim.target}, ${q(`${claim.submittedAt}+00`)}::timestamptz)`);
  const approvedAuditRows = CLAIMS.filter(claim => claim.approved).map(claim =>
    `  (${claim.target}, ${q(`${claim.verifiedAt}+00`)}::timestamptz)`);

  return `-- RR-31: deterministic fixture supplement for the synthetic seed.
--
-- Generated file: rr20-demo/seed/rr31-generate.mjs emits this exact SQL from its
-- fixed tables and fixed PRNG seed. Regenerate with 'node rr20-demo/seed/rr31-generate.mjs'
-- (byte-identical output); 'node rr20-demo/seed/rr31-generate.mjs --check' refuses
-- silently drifted output. Never edit this file by hand.
--
-- One self-contained fixture roster behind the firm 5L Labs (region APAC,
-- size bucket 'Small company'), all four recruiters region APAC:
--
--   * ${nameOf(1)} (slug ${slugOf(1)}) — six approved reviews, every category
--     rated, so the whole profile publishes; an approved ownership claim with
--     no identity provider (the demo sign-in path), so the badge reads
--     Moderator Approved (No IDP);
--   * ${nameOf(2)} (slug ${slugOf(2)}) — five approved reviews rating
--     responsiveness only (two of them also rate professionalism_respect and
--     role_clarity), so only the overall and the responsiveness cell publish
--     and the profile folds the rest into the quiet not-shown-yet summary; a
--     LinkedIn-provider claim, so the badge reads Verified owner;
--   * ${nameOf(3)} (slug ${slugOf(3)}) — three approved reviews: below the
--     five-distinct-contributor threshold everywhere, unclaimed, a quiet
--     profile on the same firm as its published siblings;
--   * ${nameOf(4)} (slug ${slugOf(4)}) — unrated: one pending review and a
--     pending ownership claim, both from fixture personas, as the moderation
--     queue's actionable items.
--
-- Six reviewer personas continue the provisioner's numbering (Seed Reviewer
-- 39-44), fixture-flagged so the sign-in picker offers them; three owner
-- personas (recruiter role) hold the claims. Fifteen reviews total (fourteen
-- approved, one pending) and ${metricRows.length} structured metric rows; no
-- free text, no URLs, no real personal data anywhere.
--
-- Every date, score and timestamp is a fixed literal — the emitted SQL never
-- consults the clock — and the public slugs are sha256-derived from the names,
-- so regenerating never changes a listing's identity or address. Applied in
-- one transaction; refuses a second run, any database missing its base tables,
-- a store below the migration head (no profile_claims.identity_provider — 0005
-- — timeline_management rows still live, or a rr_schema_migrations ledger that
-- exists without 0007 recorded — 0007), one without a moderator to
-- attribute the claim approvals to, and one that already holds a Nick Fang
-- listing. It does NOT require the rr8_conversion
-- marker, so a bare rr8 + demo-schema database can apply it too. Deliberately
-- not part of preview-seed.sql.gz: the snapshot stays the provisioner's
-- output, and preview-seed.mjs applies this step at boot on both a fresh
-- snapshot load and an already-seeded database. The committed snapshot
-- predates migrations 0002-0007, so right after a fresh load (or a
-- preview-reseed.mjs reset) the store is below head and the boot step
-- (rr31-fixture.mjs) skips with a log naming the operator step — this
-- refusal included — until the runbook's baseline+migrate
-- (docs/BACKUP-RESTORE.md §1) brings the store to head; the fixture then
-- applies itself on the next boot.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE email_hmac LIKE 'rr31-supplement-%' OR email_hmac LIKE 'rr31-owner-%') THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement is already applied; refusing to apply twice';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['users', 'recruiters', 'companies', 'profile_claims',
      'rr8_slots', 'rr8_reviews', 'rr8_metrics', 'rr8_submissions', 'rr8_audit_actions',
      'rr20_demo_profiles', 'rr20_demo_owner_moderator']) AS t(name)
    WHERE to_regclass('public.' || t.name) IS NULL) THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs the base tables (legacy + rr8 store + demo tables)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'profile_claims' AND column_name = 'identity_provider') THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs migration 0005 (profile_claims.identity_provider); run scripts/migrate.mjs per docs/BACKUP-RESTORE.md first';
  END IF;
  IF EXISTS (SELECT 1 FROM rr8_metrics WHERE dimension = 'timeline_management') THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs migration 0007 (timeline_management rows are still live); run scripts/migrate.mjs per docs/BACKUP-RESTORE.md first';
  END IF;
  -- The data checks above cannot prove 0007 ran: a store paused at ledger 0006
  -- with its timeline rows deleted passes them, takes the fixture, and then
  -- bricks the migrate the runbook prescribes — 0007 would refuse the rows the
  -- fixture wrote. Wherever the migrate's own ledger exists it must agree, so
  -- read it too; a store with no ledger table at all keeps the data checks as
  -- its only witnesses. The ledger reference sits inside its own IF branch so
  -- a database without the table never plans it.
  IF EXISTS (SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'rr_schema_migrations') THEN
    IF NOT EXISTS (SELECT 1 FROM rr_schema_migrations WHERE name = '0007-rr26-expectation-management.sql') THEN
      RAISE EXCEPTION 'the RR-31 fixture supplement needs migration 0007 recorded in rr_schema_migrations; run scripts/migrate.mjs per docs/BACKUP-RESTORE.md first';
    END IF;
  END IF;
  IF COALESCE((SELECT m.user_id FROM rr20_demo_owner_moderator m LIMIT 1),
              (SELECT min(id) FROM users WHERE role = 'moderator')) IS NULL THEN
    RAISE EXCEPTION 'the RR-31 fixture supplement needs a moderator to attribute its claim approvals to';
  END IF;
  IF EXISTS (SELECT 1 FROM recruiters WHERE lower(name) = 'nick fang') THEN
    RAISE EXCEPTION 'a Nick Fang listing already exists; the RR-31 fixture supplement refuses to add a second';
  END IF;
END $$;

-- The 5L Labs firm: create when missing (case-insensitive), and fill only NULL
-- region/size on a pre-existing one — never overwrite what a walkthrough set.
INSERT INTO companies (name, region, size_bucket, created_at, updated_at)
SELECT ${q(FIRM.name)}, ${q(FIRM.region)}, ${q(FIRM.size)}, ${q(FIRM_CREATED)}, ${q(FIRM_CREATED)}
WHERE NOT EXISTS (SELECT 1 FROM companies WHERE lower(name) = ${q(FIRM.name.toLowerCase())});
UPDATE companies SET region = COALESCE(region, ${q(FIRM.region)}),
    size_bucket = COALESCE(size_bucket, ${q(FIRM.size)}), updated_at = ${q(FIRM_CREATED)}
WHERE lower(name) = ${q(FIRM.name.toLowerCase())} AND (region IS NULL OR size_bucket IS NULL);

CREATE TEMP TABLE rr31_firm ON COMMIT DROP AS
SELECT id::bigint AS firm_id FROM companies WHERE lower(name) = ${q(FIRM.name.toLowerCase())} LIMIT 1;

-- The four fixture recruiters, all APAC, at 5L Labs.
INSERT INTO recruiters (name, public_slug, company_id, region, created_at, updated_at)
SELECT t.name, t.slug, f.firm_id, ${q(FIRM.region)}, ${q(FIRM_CREATED)}, ${q(FIRM_CREATED)}
FROM (VALUES
${recruiters.map(r => `  (${r.n}, ${q(r.name)}, ${q(slugFor(r.name))})`).join(',\n')}
) AS t(n, name, slug)
CROSS JOIN rr31_firm f;

CREATE TEMP TABLE rr31_recruiters ON COMMIT DROP AS
SELECT t.n, t.name, t.slug, r.id::bigint AS recruiter_id
FROM (VALUES
${recruiters.map(r => `  (${r.n}, ${q(r.name)}, ${q(slugFor(r.name))})`).join(',\n')}
) AS t(n, name, slug)
JOIN recruiters r ON r.public_slug = t.slug;

-- Six reviewer personas (Seed Reviewer 39-44), fixture so the picker offers
-- them. Deterministic identifiers make a second run refuse, never double-insert.
CREATE TEMP TABLE rr31_reviewers ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
  SELECT 'rr31-supplement-' || n, 'rr31-supplement-' || n, 'candidate', ${q(USER_CREATED)}, ${q(USER_CREATED)}
  FROM generate_series(1, 6) AS n
  RETURNING id, clerk_user_id
), profile AS (
  INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
  SELECT i.id, 'Seed Reviewer ' || lpad((38 + t.n)::text, 2, '0'), true
  FROM inserted i JOIN (VALUES (1), (2), (3), (4), (5), (6)) AS t(n)
    ON i.clerk_user_id = 'rr31-supplement-' || t.n
)
SELECT t.n, i.id::bigint AS contributor_id
FROM (VALUES (1), (2), (3), (4), (5), (6)) AS t(n)
JOIN inserted i ON i.clerk_user_id = 'rr31-supplement-' || t.n;

-- Three owner personas (recruiter role), one per claimable listing, named
-- after the listing they claim — the RR-15 owner-persona pattern.
CREATE TEMP TABLE rr31_personas ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
  SELECT 'rr31-owner-' || n, 'rr31-owner-' || n, 'recruiter', ${q(PERSONA_CREATED)}, ${q(PERSONA_CREATED)}
  FROM generate_series(1, 3) AS n
  RETURNING id, clerk_user_id
), profile AS (
  INSERT INTO rr20_demo_profiles (user_id, display_name, fixture)
  SELECT i.id, t.display, true
  FROM inserted i JOIN (VALUES
${personaRows.join(',\n')}
  ) AS t(n, display) ON i.clerk_user_id = 'rr31-owner-' || t.n
)
SELECT t.n, i.id::bigint AS persona_id, t.display
FROM (VALUES
${personaRows.join(',\n')}
) AS t(n, display)
JOIN inserted i ON i.clerk_user_id = 'rr31-owner-' || t.n;

-- The ownership claims: two approved (one demo-path without a provider, one
-- with the LinkedIn provider of a real-Clerk registration) and one pending.
CREATE TEMP TABLE rr31_claims ON COMMIT DROP AS
WITH inserted AS (
  INSERT INTO profile_claims (recruiter_id, user_id, verification_method, identity_provider, verified_at, created_at, updated_at)
  SELECT rc.recruiter_id, p.persona_id, 'li', t.provider, t.verified_at, t.submitted_at, COALESCE(t.verified_at, t.submitted_at)
  FROM (VALUES
${claimRows.join(',\n')}
  ) AS t(n, target_n, provider, verified_at, submitted_at)
  JOIN rr31_personas p ON p.n = t.n
  JOIN rr31_recruiters rc ON rc.n = t.target_n
  RETURNING id, recruiter_id, user_id
)
SELECT t.n, c.id::bigint AS claim_id, c.recruiter_id::bigint AS recruiter_id, per.persona_id
FROM (VALUES
${CLAIMS.map(claim => `  (${claim.persona}, ${claim.target})`).join(',\n')}
) AS t(n, target_n)
JOIN rr31_recruiters rc ON rc.n = t.target_n
JOIN rr31_personas per ON per.n = t.n
JOIN inserted c ON c.recruiter_id = rc.recruiter_id;

-- Approving a claim marks the listing verified, exactly like decideClaim.
${CLAIMS.filter(claim => claim.approved).map(claim => `UPDATE recruiters SET verified_at = ${q(claim.verifiedAt)}, updated_at = ${q(claim.verifiedAt)}
WHERE public_slug = ${q(slugOf(claim.target))};`).join('\n')}

-- The audit trail in the exact shape claims.ts writes it: the claimant
-- registers (claim_submitted, with the listing's name and slug in the notes),
-- the moderator approves (claim_approved). The pending claim stops at
-- submitted — that is the queue's actionable state.
INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes, created_at)
SELECT 'claim_submitted', c.persona_id, 'ProfileClaim', c.claim_id,
  json_build_object('recruiterId', c.recruiter_id, 'name', rc.name, 'slug', rc.slug), t.audit_at
FROM rr31_claims c
JOIN rr31_recruiters rc ON rc.recruiter_id = c.recruiter_id
JOIN (VALUES
${submittedAuditRows.join(',\n')}
) AS t(target_n, audit_at) ON t.target_n = rc.n;

INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes, created_at)
SELECT 'claim_approved', COALESCE((SELECT m.user_id FROM rr20_demo_owner_moderator m LIMIT 1),
    (SELECT min(id) FROM users WHERE role = 'moderator')), 'ProfileClaim', c.claim_id,
  json_build_object('recruiterId', c.recruiter_id), t.audit_at
FROM rr31_claims c
JOIN rr31_recruiters rc ON rc.recruiter_id = c.recruiter_id
JOIN (VALUES
${approvedAuditRows.join(',\n')}
) AS t(target_n, audit_at) ON t.target_n = rc.n;

-- The review plan: fifteen structured reviews with fixed dates and scores
-- (fourteen approved, one pending). One row per (reviewer, target) pair.
CREATE TEMP TABLE rr31_plan ON COMMIT DROP AS
SELECT t.n, t.reviewer_n, t.target_n, t.rating, t.status, t.outcome, t.recommend, t.occurred_at, t.submitted_at
FROM (VALUES
${reviewerRows.join(',\n')}
) AS t(n, reviewer_n, target_n, rating, status, outcome, recommend, occurred_at, submitted_at);

-- One slot per (reviewer, recruiter) pair — the RR-8 pair invariant.
INSERT INTO rr8_slots (recruiter_id, contributor_id)
SELECT DISTINCT rc.recruiter_id, rv.contributor_id
FROM rr31_plan p
JOIN rr31_recruiters rc ON rc.n = p.target_n
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n;

INSERT INTO rr8_reviews (slot_id, rating, status, occurred_at, outcome, would_recommend)
SELECT s.id, p.rating, p.status, p.occurred_at, p.outcome, p.recommend
FROM rr31_plan p
JOIN rr31_recruiters rc ON rc.n = p.target_n
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n
JOIN rr8_slots s ON s.recruiter_id = rc.recruiter_id AND s.contributor_id = rv.contributor_id;

-- Every slot points at its fixture review — approved or pending alike, exactly
-- the state submit() leaves behind.
UPDATE rr8_slots s SET current_review_id = r.id
FROM rr31_plan p, rr31_recruiters rc, rr31_reviewers rv, rr8_reviews r
WHERE rc.n = p.target_n AND rv.n = p.reviewer_n
  AND s.recruiter_id = rc.recruiter_id AND s.contributor_id = rv.contributor_id
  AND r.slot_id = s.id;

CREATE TEMP TABLE rr31_written ON COMMIT DROP AS
SELECT p.n, r.id::bigint AS review_id
FROM rr31_plan p
JOIN rr31_recruiters rc ON rc.n = p.target_n
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n
JOIN rr8_slots s ON s.recruiter_id = rc.recruiter_id AND s.contributor_id = rv.contributor_id
JOIN rr8_reviews r ON r.slot_id = s.id;

-- ${metricRows.length} structured metric rows; the per-dimension thresholds
-- follow from who rated what.
INSERT INTO rr8_metrics (review_id, dimension, score)
SELECT w.review_id, t.dimension, t.score
FROM rr31_written w
JOIN (VALUES
${metricRows.join(',\n')}
) AS t(plan_n, dimension, score) ON t.plan_n = w.n;

-- Submission context: one row per review, its interaction day at 09:00 UTC.
INSERT INTO rr8_submissions (contributor_id, submitted_at)
SELECT rv.contributor_id, p.submitted_at
FROM rr31_plan p
JOIN rr31_reviewers rv ON rv.n = p.reviewer_n;
`;
}

async function main() {
  const sql = await buildSupplementSql();
  const target = new URL('./rr31-fixture-supplement.sql', import.meta.url);
  const { createHash } = await import('node:crypto');
  const sha256 = createHash('sha256').update(sql).digest('hex');
  if (process.argv.includes('--check')) {
    let current = '';
    try {
      current = await readFile(target, 'utf8');
    } catch {
      console.error('rr31-generate: rr31-fixture-supplement.sql is missing; run the generator without --check to write it');
      process.exit(1);
    }
    if (current !== sql) {
      console.error('rr31-generate: rr31-fixture-supplement.sql has drifted from the generator output; regenerate it with:');
      console.error('  node rr20-demo/seed/rr31-generate.mjs');
      process.exit(1);
    }
    console.log(`rr31-generate: the committed supplement matches the generator output (sha256 ${sha256})`);
    return;
  }
  await writeFile(target, sql);
  console.log(`rr31-generate: wrote rr31-fixture-supplement.sql (sha256 ${sha256})`);
}

const invokedAsScript = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) main().catch(error => {
  console.error(`rr31-generate: ${error.message}`);
  process.exit(1);
});
