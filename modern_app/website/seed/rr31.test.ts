// RR-31: the deterministic fixture behind 5L Labs. The supplement is generated SQL,
// so these tests pin the three contracts it must keep:
//
//   * determinism — the generator emits byte-identical SQL on every run, matching
//     the committed file, with no wall-clock or random calls anywhere, and the
//     roster's names and public slugs never change (a regeneration can never
//     move a listing's address);
//   * fixture integrity — applying the supplement lands the exact roster, and
//     every refusal (second apply, missing moderator, missing base tables, a
//     store below the migration head — no profile_claims.identity_provider from
//     0005, timeline_management rows 0007 renames, or a rr_schema_migrations
//     ledger that exists without 0007 recorded — an existing Nick Fang
//     listing, a mid-flight collision) fails closed, leaving nothing behind;
//   * threshold render — the public surfaces publish exactly the aggregates the
//     five-distinct-approved-contributor threshold allows: a full profile, a
//     chosen-category profile, a meta-only profile, an unrated profile, and the
//     firm rollup that draws only on published components.
//
// Plus the boot step the seed scripts share: apply once, skip after, skip a
// store below the migration head and a walkthrough Nick Fang listing without
// ever failing the boot, fail closed on every other refusal — and the whole
// cycle proven against the real committed snapshot: seed, skip below head,
// runbook baseline+migrate, apply, reseed, skip again, migrate, apply again.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { pool, resetDb } from '../../src/test/db';
import { buildSupplementSql, drawNames, fixtureRecruiters, slugFor } from './rr31-generate.mjs';
import { ensureRr31Fixture } from './rr31-fixture.mjs';
import {
  directoryEntries,
  firmContext,
  publicFirmProfile,
  publicJson,
  publicRecruiterProfile,
  rosterContext,
  sitemapEntries,
} from '../listings';

const SUPPLEMENT = new URL('./rr31-fixture-supplement.sql', import.meta.url);

// The frozen roster — the fixture's public URLs. Regenerating must reproduce
// exactly this; a change here is a breaking change to the preview.
const ROSTER = [
  { name: 'Nick Fang', slug: '766A8689' },      // published in full, No-IDP badge
  { name: 'Tomas Zhang', slug: '52A99B26' },    // chosen category, LinkedIn badge
  { name: 'Elena Bhatt', slug: 'F34D2265' },    // below threshold, unclaimed
  { name: 'Tomas Bhatt', slug: '4394AE21' },    // unrated, queue items
];
const SLUGS = ROSTER.map(row => row.slug);

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
  await pool.query(await readFile(new URL('../../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('../demo-schema.sql', import.meta.url), 'utf8'));
});
afterAll(() => pool.end());

// The state every apply starts from: empty tables, one moderator — the same shape
// the seeded preview database always has. The moderator's identifiers deliberately
// avoid the rr31- prefix: every 'rr31-%' query in this file means fixture personas
// and nothing else.
async function cleanBase() {
  await resetDb();
  await pool.query(`INSERT INTO users (email_hmac, clerk_user_id, role, created_at, updated_at)
    VALUES ('seed-test-moderator', 'seed-test-moderator', 'moderator', now(), now())`);
}

// The supplement's temp tables are ON COMMIT DROP, so it must run inside one
// transaction on one dedicated connection — exactly how the boot helper runs it.
async function applySupplement() {
  const sql = await readFile(SUPPLEMENT, 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
  }
}

// The minimal chain a timeline_management metric row needs — the dimension
// migration 0007 renames — standing in for a store the migrate has not reached
// yet. The identifiers deliberately avoid the rr31- prefix: every 'rr31-%'
// query in this file means fixture personas and nothing else, and this chain
// is not one (a prefixed user would make the helper's presence check skip
// for the wrong reason).
async function seedBelowHeadTimelineRow() {
  await pool.query(`INSERT INTO users (email_hmac, clerk_user_id, role, created_at, updated_at)
    VALUES ('below-head-user', 'below-head-user', 'candidate', now(), now())`);
  await pool.query(`INSERT INTO companies (name, created_at, updated_at)
    VALUES ('Below Head Co', now(), now())`);
  await pool.query(`INSERT INTO recruiters (name, public_slug, company_id, created_at, updated_at)
    SELECT 'Below Head Recruiter', 'A0A0A0A0', c.id, now(), now() FROM companies c WHERE c.name = 'Below Head Co'`);
  await pool.query(`INSERT INTO rr8_slots (recruiter_id, contributor_id)
    SELECT r.id, u.id FROM recruiters r, users u WHERE r.public_slug = 'A0A0A0A0' AND u.email_hmac = 'below-head-user'`);
  await pool.query(`INSERT INTO rr8_reviews (slot_id, rating, status)
    SELECT s.id, 4, 'approved' FROM rr8_slots s`);
  await pool.query(`INSERT INTO rr8_metrics (review_id, dimension, score)
    SELECT id, 'timeline_management', 4 FROM rr8_reviews`);
}

// The migrate's ledger at 0006 — everything recorded except the last migration.
// This is the auditor's gap exactly: with the timeline rows deleted too, the
// data checks alone read the store as at-head, and only the ledger can say 0007
// never ran. Mirrors the table scripts/migrate.mjs creates.
const MIGRATIONS_THROUGH_0006 = [
  '0001-rr20-demo-profiles-fixture.sql',
  '0002-rr15-recruiter-replies.sql',
  '0003-rr15-reply-kind.sql',
  '0004-rr8-reply-tokens.sql',
  '0005-profile-claims-identity-provider.sql',
  '0006-rr23-cleanup-state.sql',
];

async function seedLedgerWithout0007() {
  await pool.query(`CREATE TABLE IF NOT EXISTS rr_schema_migrations (
    name text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
  await pool.query(`INSERT INTO rr_schema_migrations (name)
    SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [MIGRATIONS_THROUGH_0006]);
}

// 0005's effect, restored the same way the migration adds it — cleanBase
// truncates rows but never columns, so a dropped identity_provider must come
// back for the rest of the suite.
const MIGRATION_0005 = new URL('../../migrations/0005-profile-claims-identity-provider.sql', import.meta.url);

async function firmId(): Promise<number> {
  const { rows } = await pool.query(`SELECT id::int AS id FROM companies WHERE lower(name) = '5l labs'`);
  return Number(rows[0].id);
}

describe('the generator is deterministic', () => {
  it('emits byte-identical SQL on every run, matching the committed file', async () => {
    const one = await buildSupplementSql();
    const two = await buildSupplementSql();
    expect(two).toBe(one);
    // The committed supplement is generator output; a hand edit cannot slip in.
    expect(await readFile(SUPPLEMENT, 'utf8')).toBe(one);
  });

  it('never consults the clock or any random source', async () => {
    const sql = (await buildSupplementSql()).toLowerCase();
    for (const forbidden of ['now()', 'current_date', 'current_timestamp', 'clock_timestamp()', 'timeofday()', 'random()', 'setseed(', 'gen_random_uuid('])
      expect(sql).not.toContain(forbidden);
  });

  it('pins the roster: the same names, the same public slugs, every regeneration', () => {
    const roster = fixtureRecruiters();
    expect(roster.map(row => row.name)).toEqual(ROSTER.map(row => row.name));
    expect(roster.map(row => slugFor(row.name))).toEqual(SLUGS);
    expect(roster.map(row => row.role)).toEqual(['published', 'chosen-category', 'below-threshold', 'unrated']);
    // The drawn names come from the fixed seed, and the seed draw is stable.
    expect(drawNames(3)).toEqual(ROSTER.slice(1).map(row => row.name));
    expect(drawNames(3)).toEqual(drawNames(3));
  });
});

describe('applying the supplement (fixture integrity)', () => {
  beforeEach(cleanBase);

  it('lands the exact roster, personas, claims and review rows', async () => {
    await applySupplement();

    const firm = await pool.query(`SELECT name, region, size_bucket FROM companies WHERE lower(name) = '5l labs'`);
    expect(firm.rows).toEqual([{ name: '5L Labs', region: 'APAC', size_bucket: 'Small company' }]);

    const recruiters = await pool.query(`SELECT r.name, r.public_slug, r.region
      FROM recruiters r JOIN companies c ON c.id = r.company_id WHERE lower(c.name) = '5l labs' ORDER BY r.name`);
    expect(recruiters.rows.map((row: Record<string, string>) => [row.name, row.public_slug, row.region])).toEqual(
      ROSTER.slice().sort((a, b) => a.name.localeCompare(b.name)).map(row => [row.name, row.slug, 'APAC']));

    // Nine fixture personas, all flagged fixture: six reviewers continuing the
    // provisioner's numbering, three owners named after the listing they claim.
    const personas = await pool.query(`SELECT u.clerk_user_id, u.role, p.display_name, p.fixture
      FROM users u JOIN rr20_demo_profiles p ON p.user_id = u.id
      WHERE u.email_hmac LIKE 'rr31-%' ORDER BY u.clerk_user_id`);
    expect(personas.rows).toEqual([
      { clerk_user_id: 'rr31-owner-1', role: 'recruiter', display_name: 'Nick Fang', fixture: true },
      { clerk_user_id: 'rr31-owner-2', role: 'recruiter', display_name: 'Tomas Zhang', fixture: true },
      { clerk_user_id: 'rr31-owner-3', role: 'recruiter', display_name: 'Tomas Bhatt', fixture: true },
      { clerk_user_id: 'rr31-supplement-1', role: 'candidate', display_name: 'Seed Reviewer 39', fixture: true },
      { clerk_user_id: 'rr31-supplement-2', role: 'candidate', display_name: 'Seed Reviewer 40', fixture: true },
      { clerk_user_id: 'rr31-supplement-3', role: 'candidate', display_name: 'Seed Reviewer 41', fixture: true },
      { clerk_user_id: 'rr31-supplement-4', role: 'candidate', display_name: 'Seed Reviewer 42', fixture: true },
      { clerk_user_id: 'rr31-supplement-5', role: 'candidate', display_name: 'Seed Reviewer 43', fixture: true },
      { clerk_user_id: 'rr31-supplement-6', role: 'candidate', display_name: 'Seed Reviewer 44', fixture: true },
    ]);

    // The three ownership claims in their three states: approved without an
    // identity provider, approved through LinkedIn, and pending.
    const claims = await pool.query(`SELECT r.public_slug, c.verification_method, c.identity_provider,
      to_char(c.verified_at, 'YYYY-MM-DD HH24:MI') AS verified_at, c.revoked_at
      FROM profile_claims c JOIN recruiters r ON r.id = c.recruiter_id ORDER BY r.public_slug`);
    expect(claims.rows).toEqual([
      { public_slug: '4394AE21', verification_method: 'li', identity_provider: null, verified_at: null, revoked_at: null },
      { public_slug: '52A99B26', verification_method: 'li', identity_provider: 'linkedin', verified_at: '2026-10-06 10:00', revoked_at: null },
      { public_slug: '766A8689', verification_method: 'li', identity_provider: null, verified_at: '2026-10-01 09:00', revoked_at: null },
    ]);

    // Fifteen reviews (fourteen approved, one pending on the unrated sibling), every
    // slot pointing at its current review — the state submit() leaves behind.
    const reviews = await pool.query(`SELECT count(*) FILTER (WHERE status = 'approved')::int AS approved,
      count(*) FILTER (WHERE status = 'pending')::int AS pending, min(occurred_at)::text AS first, max(occurred_at)::text AS last FROM rr8_reviews`);
    expect(reviews.rows[0]).toEqual({ approved: 14, pending: 1, first: '2026-10-05', last: '2026-12-20' });
    const pending = await pool.query(`SELECT r.rating, r.status FROM rr8_reviews r
      JOIN rr8_slots s ON s.id = r.slot_id JOIN recruiters x ON x.id = s.recruiter_id WHERE x.public_slug = '4394AE21'`);
    expect(pending.rows).toEqual([{ rating: 4, status: 'pending' }]);

    const slots = await pool.query(`SELECT count(*)::int AS slots,
      count(*) FILTER (WHERE current_review_id IS NULL)::int AS unset,
      count(DISTINCT current_review_id)::int AS distinct_current FROM rr8_slots`);
    expect(slots.rows[0]).toEqual({ slots: 15, unset: 0, distinct_current: 15 });

    const metrics = await pool.query(`SELECT count(*)::int AS metrics FROM rr8_metrics`);
    expect(metrics.rows[0].metrics).toBe(46);

    // One submission row per review, its interaction day at 09:00 UTC.
    const submissions = await pool.query(`SELECT count(*)::int AS n,
      count(*) FILTER (WHERE to_char(submitted_at AT TIME ZONE 'UTC', 'HH24:MI') <> '09:00')::int AS off_time FROM rr8_submissions`);
    expect(submissions.rows[0]).toEqual({ n: 15, off_time: 0 });
  });

  it('writes the claim audit trail exactly as claims.ts does', async () => {
    await applySupplement();
    const ids = Object.fromEntries((await pool.query(`SELECT public_slug, id::int AS id FROM recruiters`)).rows
      .map((row: Record<string, unknown>) => [row.public_slug, row.id]));
    const personas = Object.fromEntries((await pool.query(`SELECT clerk_user_id, id::int AS id FROM users WHERE clerk_user_id LIKE 'rr31-owner-%'`)).rows
      .map((row: Record<string, unknown>) => [row.clerk_user_id, row.id]));
    const moderator = (await pool.query(`SELECT id::int AS id FROM users WHERE email_hmac = 'seed-test-moderator'`)).rows[0].id;

    const audit = await pool.query(`SELECT a.action, a.actor_id::int AS actor, a.notes,
      to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
      FROM rr8_audit_actions a ORDER BY action, day`);
    expect(audit.rows).toEqual([
      // The moderator approves the two verified claims.
      { action: 'claim_approved', actor: moderator, notes: { recruiterId: ids['766A8689'] }, day: '2026-10-01' },
      { action: 'claim_approved', actor: moderator, notes: { recruiterId: ids['52A99B26'] }, day: '2026-10-06' },
      // Each claimant registers first; the pending claim stops at submitted.
      { action: 'claim_submitted', actor: personas['rr31-owner-1'], notes: { recruiterId: ids['766A8689'], name: 'Nick Fang', slug: '766A8689' }, day: '2026-09-28' },
      { action: 'claim_submitted', actor: personas['rr31-owner-2'], notes: { recruiterId: ids['52A99B26'], name: 'Tomas Zhang', slug: '52A99B26' }, day: '2026-10-03' },
      { action: 'claim_submitted', actor: personas['rr31-owner-3'], notes: { recruiterId: ids['4394AE21'], name: 'Tomas Bhatt', slug: '4394AE21' }, day: '2026-12-21' },
    ]);
  });

  it('refuses to apply twice, and the refusal changes nothing', async () => {
    await applySupplement();
    const before = await pool.query(`SELECT count(*)::int AS n FROM rr8_reviews`);
    await expect(applySupplement()).rejects.toThrow('the RR-31 fixture supplement is already applied');
    const after = await pool.query(`SELECT count(*)::int AS n FROM rr8_reviews`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('refuses a database that already holds a Nick Fang listing', async () => {
    await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('nick fang', 'A1B2C3D4', now(), now())`);
    await expect(applySupplement()).rejects.toThrow('a Nick Fang listing already exists');
  });

  it('refuses a database with no moderator to attribute the claim approvals to', async () => {
    await pool.query(`DELETE FROM users WHERE role = 'moderator'`);
    await expect(applySupplement()).rejects.toThrow('needs a moderator');
  });

  it('refuses a store below migration head: no profile_claims.identity_provider (0005)', async () => {
    await pool.query(`ALTER TABLE profile_claims DROP COLUMN identity_provider`);
    try {
      await expect(applySupplement()).rejects.toThrow(/migration 0005/);
    } finally {
      // Restore 0005's effect for the rest of the suite.
      await pool.query(await readFile(MIGRATION_0005, 'utf8'));
    }
  });

  it('refuses a store below migration head: timeline_management rows still live (0007)', async () => {
    // The fixture writes expectation_management, so applying it ahead of 0007
    // would leave rows 0007's collision pre-check then refuses; the supplement
    // refuses the below-head store up front instead.
    await seedBelowHeadTimelineRow();
    await expect(applySupplement()).rejects.toThrow(/migration 0007/);
    // cleanBase's truncate cascade wipes the chain before the next test.
  });

  it('refuses a store whose ledger exists without 0007 recorded', async () => {
    // The auditor's gap: the data checks pass this store — 0005's column is
    // there and the timeline rows were deleted — but the migrate's own ledger
    // says 0007 never ran, and the fixture's expectation_management rows would
    // be exactly what 0007's collision pre-check later refuses. The refusal
    // names the ledger so it cannot be mistaken for the data-based 0007 one.
    await seedLedgerWithout0007();
    try {
      await expect(applySupplement()).rejects.toThrow(/recorded in rr_schema_migrations/);
    } finally {
      // rr_test has no ledger of its own; never leave one behind for the rest
      // of the suite.
      await pool.query('DROP TABLE IF EXISTS rr_schema_migrations');
    }
  });

  it('refuses a database missing its base tables', async () => {
    // Drop both demo tables: the precheck fires on the missing profiles table, and
    // demo-schema.sql (plain CREATE TABLE, no IF NOT EXISTS) can only re-apply as a
    // whole. A multi-statement query is one implicit transaction, so a partial
    // restore attempt would roll itself back and leave the schema broken.
    await pool.query('DROP TABLE rr20_demo_profiles, rr20_demo_owner_moderator');
    try {
      await expect(applySupplement()).rejects.toThrow('needs the base tables');
    } finally {
      // Leave the schema whole for the rest of the file, assertion or not.
      await pool.query(await readFile(new URL('../demo-schema.sql', import.meta.url), 'utf8'));
    }
  });

  it('lands nothing at all when the roster collides mid-flight', async () => {
    // A slug collision fails the recruiters insert — after the firm insert already
    // ran — so the whole transaction, firm included, must roll back.
    await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Someone Else', '766A8689', now(), now())`);
    // Pin the failure to the slug collision itself: any earlier precheck refusal
    // (missing base tables, no moderator) would prove nothing about rollback.
    await expect(applySupplement()).rejects.toThrow(/duplicate key value/i);
    for (const [sql, args] of [
      [`SELECT count(*)::int AS n FROM users WHERE email_hmac LIKE 'rr31-%'`, []],
      [`SELECT count(*)::int AS n FROM rr8_reviews`, []],
      [`SELECT count(*)::int AS n FROM companies WHERE lower(name) = '5l labs'`, []],
      [`SELECT count(*)::int AS n FROM recruiters WHERE public_slug = ANY($1)`, [['52A99B26', 'F34D2265', '4394AE21']]],
    ] as [string, unknown[]][]) {
      expect((await pool.query(sql, args)).rows[0].n).toBe(0);
    }
    // The pre-existing colliding recruiter is untouched.
    expect((await pool.query(`SELECT count(*)::int AS n FROM recruiters WHERE public_slug = '766A8689'`)).rows[0].n).toBe(1);
  });
});

describe('the fixture on the public surfaces (threshold render)', () => {
  beforeAll(async () => {
    await cleanBase();
    await applySupplement();
  });

  it('publishes Nick Fang in full, with the moderator-approved (No IDP) badge', async () => {
    const profile = await publicRecruiterProfile('766A8689');
    expect(profile?.displayName).toBe('Nick Fang');
    expect(profile?.slug).toBe('766A8689');
    expect(profile?.count).toBe(6);
    expect(profile?.average).toBeCloseTo(25 / 6, 10);
    expect(profile?.dimensions?.expectation_management).toBeCloseTo(25 / 6, 10);
    expect(profile?.dimensions?.job_match_quality).toBeCloseTo(26 / 6, 10);
    expect(profile?.dimensions?.professionalism_respect).toBeCloseTo(27 / 6, 10);
    expect(profile?.dimensions?.responsiveness).toBeCloseTo(29 / 6, 10);
    expect(profile?.dimensions?.role_clarity).toBeCloseTo(23 / 6, 10);
    expect(profile?.meta).toMatchObject({ region: 'APAC', verified: true, verification: 'moderator', companyName: '5L Labs' });
  });

  it('publishes only the chosen category for the LinkedIn-verified sibling', async () => {
    const profile = await publicRecruiterProfile('52A99B26');
    expect(profile?.displayName).toBe('Tomas Zhang');
    expect(profile?.count).toBe(5);
    expect(profile?.average).toBeCloseTo(22 / 5, 10);
    expect(profile?.dimensions?.responsiveness).toBeCloseTo(23 / 5, 10);
    // The cells only two and one reviewers scored stay null — folded into the
    // quiet not-shown-yet summary, never leaked.
    for (const dimension of ['expectation_management', 'job_match_quality', 'professionalism_respect', 'role_clarity'])
      expect(profile?.dimensions?.[dimension]).toBeNull();
    expect(profile?.meta).toMatchObject({ verified: true, verification: 'linkedin' });
  });

  it('keeps the below-threshold sibling meta-only on every surface', async () => {
    const firm = await firmId();
    const hidden = {
      slug: 'F34D2265',
      displayName: 'Elena Bhatt',
      meta: { region: 'APAC', verified: false, verification: null, companyName: '5L Labs', firmId: firm },
    };
    expect(await publicRecruiterProfile('F34D2265')).toEqual(hidden);
    expect(await publicJson('recruiter', 'F34D2265')).toEqual(hidden);
    // The sitemap still lists the page: the threshold hides aggregates, not identity.
    expect((await sitemapEntries()).some(entry => entry.kind === 'recruiter' && entry.key === 'F34D2265')).toBe(true);
  });

  it('keeps the unrated sibling invisible, its one review still pending', async () => {
    const firm = await firmId();
    expect(await publicRecruiterProfile('4394AE21')).toEqual({
      slug: '4394AE21',
      displayName: 'Tomas Bhatt',
      meta: { region: 'APAC', verified: false, verification: null, companyName: '5L Labs', firmId: firm },
    });
    const pending = await pool.query(`SELECT r.status FROM rr8_reviews r
      JOIN rr8_slots s ON s.id = r.slot_id JOIN recruiters x ON x.id = s.recruiter_id WHERE x.public_slug = '4394AE21'`);
    expect(pending.rows).toEqual([{ status: 'pending' }]);
  });

  it('rolls 5L Labs up from its published recruiters only', async () => {
    const profile = await publicFirmProfile(await firmId());
    expect(profile).toMatchObject({ displayName: '5L Labs' });
    expect(profile?.count).toBe(6); // distinct contributors across both published siblings
    expect(profile?.average).toBeCloseTo(47 / 11, 10);
    // Responsiveness is the one dimension both siblings publish, so the firm cell
    // spans all eleven reviews; every other cell is Nick Fang's alone, because
    // Tomas Zhang's pr/rc cells never publish on their own.
    expect(profile?.dimensions?.responsiveness).toBeCloseTo(52 / 11, 10);
    expect(profile?.dimensions?.expectation_management).toBeCloseTo(25 / 6, 10);
    expect(profile?.dimensions?.job_match_quality).toBeCloseTo(26 / 6, 10);
    expect(profile?.dimensions?.professionalism_respect).toBeCloseTo(27 / 6, 10);
    expect(profile?.dimensions?.role_clarity).toBeCloseTo(23 / 6, 10);
  });

  it('renders the directory cards with the same thresholds', async () => {
    const firm = await firmId();
    const page = await directoryEntries();
    expect(page.total).toBe(5); // four recruiters plus the firm
    const cards = new Map(page.entries.map(entry => [entry.key, entry]));

    const nick = cards.get('766A8689');
    expect(nick).toMatchObject({ kind: 'recruiter', name: 'Nick Fang', subtitle: '5L Labs', region: 'APAC', size: 'Small company', verified: true, verification: 'moderator' });
    expect(nick?.average).toBeCloseTo(25 / 6, 10);
    expect(nick?.count).toBe(6);
    expect(nick?.topTrait?.dimension).toBe('responsiveness'); // his strongest published cell
    expect(nick?.topTrait?.average).toBeCloseTo(29 / 6, 10);

    const chosen = cards.get('52A99B26');
    expect(chosen).toMatchObject({ name: 'Tomas Zhang', verified: true, verification: 'linkedin' });
    expect(chosen?.average).toBeCloseTo(22 / 5, 10);
    expect(chosen?.topTrait?.dimension).toBe('responsiveness');

    for (const key of ['F34D2265', '4394AE21']) {
      expect(cards.get(key)).toMatchObject({ verified: false, verification: null });
      expect('average' in (cards.get(key) ?? {})).toBe(false);
    }

    const firmCard = cards.get(String(firm));
    expect(firmCard).toMatchObject({ kind: 'firm', name: '5L Labs', subtitle: 'Recruiting firm', region: 'APAC', size: 'Small company' });
    expect(firmCard?.average).toBeCloseTo(47 / 11, 10);
    expect(firmCard?.count).toBe(6);
  });

  it('lists the firm roster with published scores only', async () => {
    const firm = await firmId();
    const roster = await rosterContext(firm);
    expect(roster.type).toBe('roster');
    expect(roster.total).toBe(4);
    expect(roster.recruiters.map(row => row.slug)).toEqual(['F34D2265', '766A8689', '4394AE21', '52A99B26']);
    const nick = roster.recruiters.find(row => row.slug === '766A8689');
    expect(nick?.average).toBeCloseTo(25 / 6, 10);
    expect(nick?.count).toBe(6);
    for (const slug of ['F34D2265', '4394AE21'])
      expect('average' in (roster.recruiters.find(row => row.slug === slug) ?? {})).toBe(false);
  });

  it('names the firm behind a recruiter with only the published rollup', async () => {
    const firm = await firmId();
    const context = await firmContext(firm);
    expect(context?.type).toBe('firm');
    expect(context?.name).toBe('5L Labs');
    expect(context?.count).toBe(6);
    expect(context?.average).toBeCloseTo(47 / 11, 10);
  });
});

describe('the boot helper behind preview-seed and preview-reseed', () => {
  beforeEach(cleanBase);

  it('applies the fixture once, then skips without touching anything', async () => {
    const client = await pool.connect();
    try {
      await expect(ensureRr31Fixture(client)).resolves.toBe(true);
      const before = await client.query(`SELECT count(*)::int AS n FROM rr8_reviews`);
      await expect(ensureRr31Fixture(client)).resolves.toBe(false);
      const after = await client.query(`SELECT count(*)::int AS n FROM rr8_reviews`);
      expect(before.rows[0].n).toBe(15);
      expect(after.rows[0].n).toBe(before.rows[0].n);
    } finally {
      client.release();
    }
  });

  it('fails closed when the supplement refuses the database', async () => {
    await pool.query(`DELETE FROM users WHERE role = 'moderator'`);
    const client = await pool.connect();
    try {
      await expect(ensureRr31Fixture(client)).rejects.toThrow('needs a moderator');
    } finally {
      client.release();
    }
  });

  it('applies even on a session the snapshot load poisoned (empty search_path)', async () => {
    // The pg_dump snapshot ends with set_config('search_path', '', false) —
    // session wide, on the very client that then runs this step — and the
    // supplement's names are unqualified. The step must fix the session itself.
    const client = await pool.connect();
    try {
      await client.query(`SELECT set_config('search_path', '', false)`);
      try {
        await expect(ensureRr31Fixture(client)).resolves.toBe(true);
      } finally {
        // Never hand a poisoned session back to the pool.
        await client.query('RESET search_path');
      }
      const applied = await client.query(`SELECT count(*)::int AS n FROM rr8_reviews`);
      expect(applied.rows[0].n).toBe(15);
    } finally {
      client.release();
    }
  });

  it('skips — does not fail — a store below migration head (no identity_provider)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await pool.query(`ALTER TABLE profile_claims DROP COLUMN identity_provider`);
      const client = await pool.connect();
      try {
        await expect(ensureRr31Fixture(client)).resolves.toBe(false);
      } finally {
        client.release();
        // Restore 0005's effect for the rest of the suite.
        await pool.query(await readFile(MIGRATION_0005, 'utf8'));
      }
      const logs = spy.mock.calls.map(args => args.join(' '));
      expect(logs.some(line => line.includes('below the migration head') && line.includes('0005'))).toBe(true);
      // Skipped, not applied.
      expect((await pool.query(`SELECT count(*)::int AS n FROM users WHERE email_hmac LIKE 'rr31-%'`)).rows[0].n).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips — does not fail — a store below migration head (timeline_management rows)', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await seedBelowHeadTimelineRow();
      const client = await pool.connect();
      try {
        await expect(ensureRr31Fixture(client)).resolves.toBe(false);
      } finally {
        client.release();
      }
      const logs = spy.mock.calls.map(args => args.join(' '));
      expect(logs.some(line => line.includes('below the migration head') && line.includes('0007'))).toBe(true);
      expect((await pool.query(`SELECT count(*)::int AS n FROM users WHERE email_hmac LIKE 'rr31-%'`)).rows[0].n).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips — does not fail — a store whose ledger stopped before 0007, data checks green', async () => {
    // The auditor's gap exactly: 0005's column is there and the timeline rows
    // were deleted, so only the migrate's ledger can say 0007 never ran. The
    // skip must name the ledger so the log cannot read as the data-based one.
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await seedLedgerWithout0007();
      const client = await pool.connect();
      try {
        await expect(ensureRr31Fixture(client)).resolves.toBe(false);
      } finally {
        client.release();
        await pool.query('DROP TABLE IF EXISTS rr_schema_migrations');
      }
      const logs = spy.mock.calls.map(args => args.join(' '));
      expect(logs.some(line => line.includes('below the migration head') && line.includes('rr_schema_migrations'))).toBe(true);
      // Skipped, not applied.
      expect((await pool.query(`SELECT count(*)::int AS n FROM users WHERE email_hmac LIKE 'rr31-%'`)).rows[0].n).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('skips — does not fail — a walkthrough Nick Fang listing, pointing at the reset', async () => {
    // A sign-up can register its own Nick Fang through the public form; user
    // data must never brick the boot, so the step skips and says how to reset.
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
        VALUES ('Nick Fang', 'Z9Z9Z9Z9', now(), now())`);
      const client = await pool.connect();
      try {
        await expect(ensureRr31Fixture(client)).resolves.toBe(false);
      } finally {
        client.release();
      }
      const logs = spy.mock.calls.map(args => args.join(' '));
      expect(logs.some(line => line.includes('preview-reseed.mjs'))).toBe(true);
      expect((await pool.query(`SELECT count(*)::int AS n FROM users WHERE email_hmac LIKE 'rr31-%'`)).rows[0].n).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the boot path on a real snapshot', () => {
  // The auditor's blocker, end to end: the committed preview-seed.sql.gz is below
  // the migration head, so a fresh boot must seed the snapshot and skip the
  // fixture (never fail), the runbook's baseline+migrate must bring the store
  // to head, and the next boot must land the fixture by itself — the same
  // cycle a preview-reseed.mjs reset repeats. Scratch database per
  // scripts/migrate.test.ts (never rr_test, which this suite truncates), one
  // child process per command, exactly as the service start command and the
  // runbook run them.
  const run = promisify(execFile);
  const here = dirname(fileURLToPath(import.meta.url));
  const testUrl = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test');
  const scratchName = `rr31_boot_${process.pid}`;
  const scratchUrl = (() => {
    const url = new URL(testUrl);
    url.pathname = `/${scratchName}`;
    return url.toString();
  })();
  const env = { ...process.env, DATABASE_URL: scratchUrl };
  const boot = () => run(process.execPath, [join(here, 'preview-seed.mjs')], { env }).then(result => result.stdout);
  const migrate = (...args: string[]) =>
    run(process.execPath, [join(here, '../../scripts/migrate.mjs'), ...args], { env }).then(result => result.stdout);
  const baseline = () =>
    run(process.execPath, [join(here, '../../scripts/migrate.mjs'), '--baseline'], { env }).catch(error => error);

  let adminClient: pg.Client;

  beforeAll(async () => {
    const admin = new URL(testUrl);
    admin.pathname = '/postgres';
    adminClient = new pg.Client({ connectionString: admin.toString() });
    await adminClient.connect();
    await adminClient.query(`DROP DATABASE IF EXISTS ${scratchName}`);
    await adminClient.query(`CREATE DATABASE ${scratchName}`);
  });
  afterAll(async () => {
    await adminClient.query(`DROP DATABASE IF EXISTS ${scratchName}`);
    await adminClient.end();
  });

  it('seeds a fresh database, skips below head, then lands the fixture after the runbook migrate', { timeout: 240_000 }, async () => {
    // 1. Fresh boot: the snapshot applies, and the fixture skips — the snapshot
    //    is below the migration head, and the skip says the operator step.
    const first = await boot();
    expect(first).toContain('preview-seed: applied the synthetic snapshot');
    expect(first).toContain('rr31-fixture: the store is below the migration head');

    const scratch = new pg.Client({ connectionString: scratchUrl });
    await scratch.connect();
    try {
      const rr31Users = () => scratch.query(`SELECT count(*)::int AS n FROM public.users WHERE email_hmac LIKE 'rr31-%'`).then(r => r.rows[0].n);
      expect(await rr31Users()).toBe(0);

      // 2. A second boot on the still-below-head store skips again — a boot can
      //    never fail on a store the runbook has not migrated yet.
      const second = await boot();
      expect(second).toContain('already seeded');
      expect(second).toContain('below the migration head');
      expect(await rr31Users()).toBe(0);

      // 3. The runbook (docs/BACKUP-RESTORE.md §1): the baseline records 0001
      //    and refuses at 0002 on this stale snapshot — the documented refusal —
      //    then the plain migrate applies 0002-0007 for real, leaving no
      //    timeline rows behind.
      const refusal = await baseline();
      expect(refusal.code).toBe(1);
      expect(String(refusal.stderr)).toContain('baseline refuses to record 0002');
      expect((await migrate()).trim()).toBe('migrate: applied 6, already applied 1');
      expect((await scratch.query(`SELECT count(*)::int AS n FROM public.rr8_metrics WHERE dimension = 'timeline_management'`)).rows[0].n).toBe(0);

      // 4. The boot after the migrate lands the fixture by itself.
      const third = await boot();
      expect(third).toContain('already seeded');
      expect(third).toContain('rr31-fixture: applied the deterministic fixture (9 fixture personas, 15 reviews)');
      expect((await scratch.query(`SELECT count(*)::int AS n FROM public.recruiters WHERE lower(name) = 'nick fang'`)).rows[0].n).toBe(1);
      expect(await rr31Users()).toBe(9);

      // 5. A reseed wipes everything back to snapshot level; the fixture skips
      //    there (exit 0, never a brick), and the cycle repeats.
      const confirm = /const SNAPSHOT_SHA256 = '([0-9a-f]+)'/.exec(
        await readFile(new URL('./preview-reseed.mjs', import.meta.url), 'utf8'))?.[1];
      expect(confirm).toBeTruthy();
      const reseed = await run(process.execPath, [join(here, 'preview-reseed.mjs')],
        { env: { ...env, RR20_PREVIEW_RESEED_CONFIRM: confirm } }).then(result => result.stdout);
      expect(reseed).toContain('preview-reseed: restored the committed fixture snapshot');
      expect(reseed).toContain('below the migration head');
      expect(await rr31Users()).toBe(0);

      // 6. Baseline+migrate again on the reset store, then boot: the fixture
      //    re-applies with no operator step beyond the runbook's.
      const refusalAgain = await baseline();
      expect(refusalAgain.code).toBe(1);
      expect(String(refusalAgain.stderr)).toContain('baseline refuses to record 0002');
      expect((await migrate()).trim()).toBe('migrate: applied 6, already applied 1');
      const fourth = await boot();
      expect(fourth).toContain('rr31-fixture: applied the deterministic fixture (9 fixture personas, 15 reviews)');
      expect(await rr31Users()).toBe(9);
    } finally {
      await scratch.end();
    }
  });
});
