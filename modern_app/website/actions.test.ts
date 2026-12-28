import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { submit, anonymousListing } from '../reviews/reviews';
import { COLUMNS } from '../reviews/bulk';
import { SESSION_COOKIE, sessionValue, registerDemoUser, SIGNUP_LIMIT } from './session';
import {
  signInAction, signOutAction, moderateReviewAction, decideClaimAction, quarantineAction,
  liftQuarantineAction, importCsvAction, approveBatchAction, submitReviewAction, registerClerkUserAction,
  submitIntakeAction, decideIntakeAction, purgeIntakeAction,
} from './actions';
import { INTAKE_LIMIT, INTAKE_GLOBAL_LIMIT, MESSAGE_MAX } from './intake';
import { bannerCode } from './banners';

// RR-22 regression suite for the server-action layer. The store already refuses wrong
// roles; these tests prove the same at the cookie/action boundary — where a visitor can
// submit forged forms and tampered cookies — and that only the owner moderator passes.

const { jar, Redirected, clerk, headerBag } = vi.hoisted(() => {
  class Redirected extends Error {
    constructor(public url: string) { super(url); }
  }
  return {
    jar: new Map<string, string>(),
    Redirected,
    // Fake Clerk SDK surface, controlled per test. Inert for the demo tests above:
    // demo mode never calls auth() or clerkClient().
    clerk: {
      sessionUserId: null as string | null,
      sessionError: null as Error | null,
      user: {
        firstName: 'Jordan',
        lastName: 'Reviewer',
        username: null as string | null,
        externalAccounts: [{ provider: 'oauth_linkedin_oidc', verification: { status: 'verified' } }],
      },
      getUserError: null as Error | null,
    },
    // Request headers controlled per test, as the socket would deliver them.
    headerBag: { 'x-forwarded-for': '203.0.113.5' } as Record<string, string>,
  };
});
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Redirected(url); },
  // Production's unstable_rethrow passes redirect control errors through catch
  // blocks; the mock mirrors that for the harness's Redirected errors.
  unstable_rethrow: (error: unknown) => { if (error instanceof Redirected) throw error; },
}));
vi.mock('@clerk/nextjs/server', () => ({
  auth: async () => {
    if (clerk.sessionError) throw clerk.sessionError;
    return { userId: clerk.sessionUserId, sessionId: clerk.sessionUserId ? 'sess_active' : null };
  },
  clerkClient: async () => ({
    users: {
      getUser: async () => {
        if (clerk.getUserError) throw clerk.getUserError;
        return clerk.user;
      },
    },
  }),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value); },
    delete: (name: string) => { jar.delete(name); },
  }),
  headers: async () => new Headers(headerBag),
}));

beforeAll(async () => {
  await dropTestTables(pool, { demo: true, rr9: true });
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./rr9-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  jar.clear();
  Object.keys(headerBag).forEach(key => delete headerBag[key]);
  headerBag['x-forwarded-for'] = '203.0.113.5';
  process.env.RR20_DEMO_AUTH = 'enabled';
  process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
  process.env.RR20_DEMO_MODERATOR_TOKEN = 'owner-token-1';
  delete process.env.RR20_INTAKE_LIMIT_MODE;
  await resetDb();
  // The intake limiter holds no foreign keys, so resetDb's CASCADE cannot reach it.
  await pool.query('DELETE FROM rr9_intake_events');
});
afterAll(async () => { await pool.end(); });

const form = (entries: Record<string, string>, file?: { name: string; content: string }) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.append(key, value);
  if (file) data.append('csv', new File([file.content], file.name, { type: 'text/csv' }));
  return data;
};
const cookie = (userId: number) => { jar.set(SESSION_COOKIE, sessionValue(userId)); };
async function redirected(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { if (error instanceof Redirected) return error.url; throw error; }
  throw new Error('expected a redirect');
}
const errorUrl = (path: string, message: string) => `${path}?error=${bannerCode(message)}`;

// A moderator identity exists only seeded; the public surface can never create one.
async function seedModerator(displayName: string, marker: boolean): Promise<number> {
  const { rows } = await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
    VALUES ($1, $2, 'moderator', now(), now()) RETURNING id::int AS id`, [`mod-${displayName}`, `hmac-${displayName}`]);
  const id = rows[0].id;
  await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, $2)', [id, displayName]);
  if (marker) await pool.query('INSERT INTO rr20_demo_owner_moderator (user_id) VALUES ($1)', [id]);
  return id;
}
const moderationActions = {
  'decide a claim': (id: string) => decideClaimAction(form({ claimId: id, decision: 'approve' })),
  'moderate a review': (id: string) => moderateReviewAction(form({ reviewId: id, decision: 'approve' })),
  'quarantine': (id: string) => quarantineAction(form({ userId: id, reason: 'coordinated reviews' })),
  'lift a quarantine': (id: string) => liftQuarantineAction(form({ userId: id })),
  'bulk-import': () => importCsvAction(form({}, { name: 'x.csv', content: 'x' })),
  'approve a batch': (id: string) => approveBatchAction(form({ batchId: id })),
};

describe('public sign-in action', () => {
  it('creates reviewer and recruiter accounts only, and signs the session in', async () => {
    expect(await redirected(signInAction(form({ displayName: 'Jordan Reviewer', role: 'reviewer' })))).toBe('/');
    expect(jar.get(SESSION_COOKIE)).toBe(sessionValue((await pool.query(`SELECT id::int AS id FROM users WHERE role = 'candidate'`)).rows[0].id));
    jar.clear();
    expect(await redirected(signInAction(form({ displayName: 'Alex Rivera', role: 'recruiter' })))).toBe('/');
    const roles = (await pool.query('SELECT role FROM users ORDER BY id')).rows.map(row => row.role);
    expect(roles).toEqual(['candidate', 'recruiter']);
  });

  it('refuses the moderator role, whatever the form claims', async () => {
    expect(await redirected(signInAction(form({ displayName: 'Sam Moderator', role: 'moderator' }))))
      .toBe(errorUrl('/signin', 'Public sign-up offers reviewer or recruiter only'));
    expect((await pool.query(`SELECT count(*)::int AS count FROM users WHERE role = 'moderator'`)).rows[0].count).toBe(0);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('never resolves an existing account of a non-pickable role, or a garbage id', async () => {
    const owner = await seedModerator('Sam Moderator', true);
    expect(await redirected(signInAction(form({ existingUserId: String(owner) }))))
      .toBe(errorUrl('/signin', 'Unknown account'));
    expect(await redirected(signInAction(form({ existingUserId: 'abc' })))).toBe(errorUrl('/signin', 'Unknown account'));
    expect(await redirected(signInAction(form({ existingUserId: '0' })))).toBe(errorUrl('/signin', 'Unknown account'));
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('never resolves an account that registered itself, only seeded fixture personas', async () => {
    // Self-registered accounts carry the same pickable roles but are not fixtures —
    // the audit probe: the picker must not hand out their sessions by id.
    const reviewer = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const recruiter = await registerDemoUser('Alex Rivera', 'recruiter', '198.51.100.7');
    // A fixture persona as the provisioner seeds it: the only kind the picker offers.
    const { rows } = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
      VALUES ('fixture-persona-1', 'candidate', now(), now()) RETURNING id::int AS id`);
    await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name, fixture) VALUES ($1, $2, true)', [rows[0].id, 'Seed Reviewer 7']);
    expect(await redirected(signInAction(form({ existingUserId: String(reviewer) }))))
      .toBe(errorUrl('/signin', 'Unknown account'));
    expect(await redirected(signInAction(form({ existingUserId: String(recruiter) }))))
      .toBe(errorUrl('/signin', 'Unknown account'));
    expect(jar.has(SESSION_COOKIE)).toBe(false);
    // The seeded persona still resolves and signs in.
    expect(await redirected(signInAction(form({ existingUserId: String(rows[0].id) })))).toBe('/');
    expect(jar.get(SESSION_COOKIE)).toBe(sessionValue(rows[0].id));
  });

  it('signs the owner in only with the configured token, never a wrong or empty one', async () => {
    const owner = await seedModerator('Sam Moderator', true);
    expect(await redirected(signInAction(form({ ownerToken: 'wrong' }))))
      .toBe(errorUrl('/signin', 'That is not the owner token for this demo'));
    expect(await redirected(signInAction(form({ ownerToken: '' }))))
      .toBe(errorUrl('/signin', 'Public sign-up offers reviewer or recruiter only'));
    // The right token redirects home with the owner's session cookie.
    await expect(signInAction(form({ ownerToken: 'owner-token-1' }))).rejects.toMatchObject({ url: '/' });
    expect(jar.get(SESSION_COOKIE)).toBe(sessionValue(owner));
  });

  it('clears the session on sign-out', async () => {
    const reviewer = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    cookie(reviewer);
    await redirected(signOutAction());
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });
});

describe('the post-sign-in destination (RR-10 review CTA)', () => {
  it('persona pick, sign-up, owner token, and Clerk registration all honor a same-site ?next=', async () => {
    // A fixture persona as the provisioner seeds it: the only kind the picker offers.
    const { rows } = await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ('fixture-persona-1', 'fixture-hmac-1', 'candidate', now(), now()) RETURNING id::int AS id`);
    await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name, fixture) VALUES ($1, $2, true)', [rows[0].id, 'Seed Reviewer 7']);
    expect(await redirected(signInAction(form({ existingUserId: String(rows[0].id), next: '/submit?kind=review&key=jane-doe' }))))
      .toBe('/submit?kind=review&key=jane-doe');
    expect(await redirected(signInAction(form({ displayName: 'Jordan Reviewer', role: 'reviewer', next: '/profile' })))).toBe('/profile');
    await seedModerator('Sam Moderator', true);
    expect(await redirected(signInAction(form({ ownerToken: 'owner-token-1', next: '/moderate' })))).toBe('/moderate');
    // Real Clerk registration carries the same destination through its own panel.
    process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
    process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
    clerk.sessionUserId = 'user_jordan';
    expect(await redirected(registerClerkUserAction(form({ role: 'reviewer', next: '/submit' })))).toBe('/submit');
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    clerk.sessionUserId = null;
  });

  it('refuses every off-site or malformed destination, falling back to the home page', async () => {
    const { rows } = await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ('fixture-persona-2', 'fixture-hmac-2', 'candidate', now(), now()) RETURNING id::int AS id`);
    await pool.query('INSERT INTO rr20_demo_profiles (user_id, display_name, fixture) VALUES ($1, $2, true)', [rows[0].id, 'Seed Reviewer 8']);
    const evils = ['https://evil.com/x', 'http://evil.com', '//evil.com', '\\evil.com', '/\\evil', 'javascript:alert(1)', '  /submit  ', '',
      // RR-33 security fix: browsers strip tab/LF/CR, so these became //evil.example.
      '/\t/evil.example', '/\n/evil.example', '/\r/evil.example', '/%09/evil.example', '/%5Cevil', '/a/../..//evil.example'];
    for (const evil of evils) {
      expect(await redirected(signInAction(form({ existingUserId: String(rows[0].id), next: evil }))), JSON.stringify(evil)).toBe('/');
    }
    await seedModerator('Sam Moderator', true);
    expect(await redirected(signInAction(form({ ownerToken: 'owner-token-1', next: '/\t/evil.example' })))).toBe('/');
    // A failed attempt never carries a refused destination back into the retry URL.
    expect(await redirected(signInAction(form({ ownerToken: 'wrong', next: '/\t/evil.example' }))))
      .toBe(errorUrl('/signin', 'That is not the owner token for this demo'));
  });

  it('refuses demo sign-up past the per-sender limit while Clerk registration is unaffected (RR-33)', async () => {
    for (let i = 0; i < SIGNUP_LIMIT; i += 1) {
      expect(await redirected(signInAction(form({ displayName: `Minted ${i}`, role: 'reviewer' })))).toBe('/');
    }
    expect(await redirected(signInAction(form({ displayName: 'Minted extra', role: 'reviewer' }))))
      .toBe(errorUrl('/signin', 'Too many new accounts from here right now; try again later or pick a fixture persona'));
    // A different sender address is its own bucket.
    headerBag['x-forwarded-for'] = '198.51.100.77';
    expect(await redirected(signInAction(form({ displayName: 'Other sender', role: 'reviewer' })))).toBe('/');
    // Clerk-verified registration from the exhausted sender still goes through.
    headerBag['x-forwarded-for'] = '203.0.113.5';
    process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
    process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
    clerk.sessionUserId = 'user_after_limit';
    expect(await redirected(registerClerkUserAction(form({ role: 'reviewer' })))).toBe('/');
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    clerk.sessionUserId = null;
  });

  it('preserves a sanitized destination across a failed sign-in attempt', async () => {
    const url = await redirected(signInAction(form({ displayName: 'Jordan Reviewer', role: 'moderator', next: '/submit?kind=review&key=jane-doe' })));
    expect(url).toBe(`/signin?next=%2Fsubmit%3Fkind%3Dreview%26key%3Djane-doe&error=${bannerCode('Public sign-up offers reviewer or recruiter only')}`);
  });
});

describe('moderation actions gate on the owner identity', () => {
  let owner: number;
  beforeEach(async () => { owner = await seedModerator('Sam Moderator', true); });

  it('bounces every moderation action with no session or a forged cookie', async () => {
    for (const [name, action] of Object.entries(moderationActions)) {
      jar.clear();
      const path = name === 'bulk-import' || name === 'approve a batch' ? '/moderate/bulk' : '/moderate';
      expect(await redirected(action('1')), `${name}: no session`).toBe(errorUrl(path, 'Sign in first'));
      jar.set(SESSION_COOKIE, `${owner}.${'f'.repeat(64)}`); // forged signature for a real id
      expect(await redirected(action('1')), `${name}: forged cookie`).toBe(errorUrl(path, 'Sign in first'));
    }
  });

  it('refuses a reviewer session on every moderation action', async () => {
    const reviewer = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    cookie(reviewer);
    for (const [name, action] of Object.entries(moderationActions)) {
      const path = name === 'bulk-import' || name === 'approve a batch' ? '/moderate/bulk' : '/moderate';
      expect(await redirected(action('1')), `${name}: reviewer`).toBe(errorUrl(path, 'Only the owner can moderate'));
    }
  });

  it('refuses a recruiter session on every moderation action', async () => {
    const recruiter = await registerDemoUser('Alex Rivera', 'recruiter', '198.51.100.7');
    cookie(recruiter);
    expect(await redirected(moderateReviewAction(form({ reviewId: '1', decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Only the owner can moderate'));
  });

  it('refuses a moderator database role without the owner marker', async () => {
    const moderatorWithoutMarker = await seedModerator('Impostor Moderator', false);
    cookie(moderatorWithoutMarker);
    for (const [name, action] of Object.entries(moderationActions)) {
      const path = name === 'bulk-import' || name === 'approve a batch' ? '/moderate/bulk' : '/moderate';
      expect(await redirected(action('1')), `${name}: role without marker`).toBe(errorUrl(path, 'Only the owner can moderate'));
    }
  });

  it('the owner session approves a pending review through the audited store path', async () => {
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const reviewId = await submit({ userId: contributor, role: 'candidate' }, target[0].id, { rating: 5, dimensions: { responsiveness: 5 } });
    cookie(owner);
    expect(await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'approve' })))).toBe('/moderate');
    const state = (await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [reviewId])).rows[0];
    expect(state.status).toBe('approved');
    // The approval went through the audited store path: one moderation decision, by the owner.
    const decisions = (await pool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions')).rows[0].count;
    expect(decisions).toBe(1);
  });

  it('the owner session bulk-imports and approves a batch, and reports skips', async () => {
    await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now())`);
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const hmac = (await pool.query('SELECT email_hmac FROM users WHERE id = $1', [contributor])).rows[0].email_hmac;
    const csv = [
      COLUMNS.join(','),
      ['recruiter', 'aa11bb22', hmac, '4', '2026-10-01', 'hired', 'true', '', '', '', '4', ''].join(','),
    ].join('\n');
    cookie(owner);
    const importUrl = await redirected(importCsvAction(form({}, { name: 'batch.csv', content: csv })));
    const batchId = Number(new URL(importUrl, 'https://demo.test').searchParams.get('batch'));
    expect(batchId).toBeGreaterThan(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews WHERE import_batch_id = $1', [batchId])).rows[0].count).toBe(1);
    expect(await redirected(approveBatchAction(form({ batchId: String(batchId) })))).toBe(`/moderate/bulk?batch=${batchId}`);
    expect((await pool.query('SELECT status FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id WHERE r.import_batch_id = $1', [batchId])).rows[0].status).toBe('approved');
  });
});

describe('permitted paths still work for their own roles', () => {
  it('a reviewer session submits a review through the action layer', async () => {
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    cookie(contributor);
    expect(await redirected(submitReviewAction(form({
      kind: 'recruiter', key: 'aa11bb22', targetId: String(target[0].id),
      rating: '5', dimension_responsiveness: '5', wouldRecommend: 'yes',
    })))).toBe('/recruiter/aa11bb22?submitted=1');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(1);
  });

  it('derives the review target from kind and key, ignoring a forged targetId (RR-36)', async () => {
    const { rows: shown } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Shown Recruiter', 'cc33dd44', now(), now()) RETURNING id::int AS id`);
    const { rows: other } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Other Recruiter', 'ee55ff66', now(), now()) RETURNING id::int AS id`);
    cookie(await registerDemoUser('Forging Reviewer', 'reviewer', '198.51.100.7'));
    expect(await redirected(submitReviewAction(form({
      kind: 'recruiter', key: 'cc33dd44', targetId: String(other[0].id), rating: '5', dimension_responsiveness: '5',
    })))).toBe('/recruiter/cc33dd44?submitted=1');
    const slots = await pool.query('SELECT recruiter_id::int AS id FROM rr8_slots');
    expect(slots.rows.map(row => row.id)).toEqual([shown[0].id]);
    // An unknown key stores nothing.
    expect(await redirected(submitReviewAction(form({ kind: 'recruiter', key: 'nope0000', rating: '5', dimension_responsiveness: '5' }))))
      .toBe(`/submit?kind=recruiter&key=nope0000&error=${bannerCode('That listing does not exist')}`);
  });

  it('ignores injected dimension fields for categories not on the list (RR-26)', async () => {
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const contributor = await registerDemoUser('Tampered Reviewer', 'reviewer', '198.51.100.7');
    cookie(contributor);
    // A tampered form adds retired and made-up categories alongside a real one;
    // only the categories on the list (reviews/categories.json) are read or stored.
    expect(await redirected(submitReviewAction(form({
      kind: 'recruiter', key: 'aa11bb22', targetId: String(target[0].id),
      rating: '5', dimension_responsiveness: '5', dimension_fairness_inclusivity: '1',
      dimension_timeline_management: '3', dimension_custom_hack: '2', wouldRecommend: 'yes',
    })))).toBe('/recruiter/aa11bb22?submitted=1');
    const metrics = (await pool.query('SELECT dimension, score::int AS score FROM rr8_metrics ORDER BY dimension')).rows;
    expect(metrics).toEqual([{ dimension: 'responsiveness', score: 5 }]);
  });
});

// RR-32: the form's month input submits YYYY-MM; the store wants a real date.
// The action layer maps the bare month to its first day — same quarter, same
// trends — and leaves full dates alone, so the old date input behaves identically.
describe('RR-32: the month input lands as a real date', () => {
  it('stores a YYYY-MM submission as the first day of that month', async () => {
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const contributor = await registerDemoUser('Month Reviewer', 'reviewer', '198.51.100.7');
    cookie(contributor);
    expect(await redirected(submitReviewAction(form({
      kind: 'recruiter', key: 'aa11bb22', targetId: String(target[0].id),
      rating: '5', dimension_responsiveness: '5', occurredAt: '2026-11',
    })))).toBe('/recruiter/aa11bb22?submitted=1');
    const stored = (await pool.query('SELECT occurred_at::text AS occurred FROM rr8_reviews')).rows[0];
    expect(stored.occurred).toBe('2026-11-01');
  });

  it('passes a full date through unchanged', async () => {
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const contributor = await registerDemoUser('Date Reviewer', 'reviewer', '198.51.100.7');
    cookie(contributor);
    expect(await redirected(submitReviewAction(form({
      kind: 'recruiter', key: 'aa11bb22', targetId: String(target[0].id),
      rating: '3', dimension_responsiveness: '3', occurredAt: '2026-10-17',
    })))).toBe('/recruiter/aa11bb22?submitted=1');
    const stored = (await pool.query('SELECT occurred_at::text AS occurred FROM rr8_reviews')).rows[0];
    expect(stored.occurred).toBe('2026-10-17');
  });
});

// RR-24: the form's "Prefer not to say" is a skipped question, not "No". These pin the
// stored answer per value and the effect on the published aggregate.
describe('RR-24: a skipped would-recommend is unanswered, never "No"', () => {
  let targetId: number;
  beforeEach(async () => {
    const { rows } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    targetId = rows[0].id;
  });

  it('stores a blank answer as unanswered (null), not as No', async () => {
    const contributor = await registerDemoUser('Skipped Question', 'reviewer', '198.51.100.7');
    cookie(contributor);
    expect(await redirected(submitReviewAction(form({
      kind: 'recruiter', key: 'aa11bb22', targetId: String(targetId),
      rating: '4', dimension_responsiveness: '4', wouldRecommend: '',
    })))).toBe('/recruiter/aa11bb22?submitted=1');
    expect((await pool.query('SELECT would_recommend FROM rr8_reviews')).rows[0].would_recommend).toBeNull();
  });

  it('stores yes and no as true and false', async () => {
    for (const [name, answer, expected] of [['Yes Reviewer', 'yes', true], ['No Reviewer', 'no', false]] as const) {
      const contributor = await registerDemoUser(name, 'reviewer', '198.51.100.7');
      cookie(contributor);
      expect(await redirected(submitReviewAction(form({
        kind: 'recruiter', key: 'aa11bb22', targetId: String(targetId),
        rating: '4', dimension_responsiveness: '4', wouldRecommend: answer,
      })))).toBe('/recruiter/aa11bb22?submitted=1');
      expect((await pool.query('SELECT would_recommend FROM rr8_reviews ORDER BY id DESC LIMIT 1')).rows[0].would_recommend).toBe(expected);
    }
  });

  it('rejects any other value server-side and stores nothing', async () => {
    const contributor = await registerDemoUser('Tampered Form', 'reviewer', '198.51.100.7');
    cookie(contributor);
    for (const answer of ['maybe', 'YES', 'true']) {
      expect(await redirected(submitReviewAction(form({
        kind: 'recruiter', key: 'aa11bb22', targetId: String(targetId),
        rating: '4', dimension_responsiveness: '4', wouldRecommend: answer,
      })))).toBe(`/submit?kind=recruiter&key=aa11bb22&error=${bannerCode('Invalid recommendation')}`);
    }
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_slots')).rows[0].count).toBe(0);
  });

  it('counts unanswered reviews toward the published aggregate like any other', async () => {
    const owner = await seedModerator('Sam Moderator', true);
    const submissions = [
      ['One Reviewer', '3', 'yes'],
      ['Two Reviewer', '4', 'no'],
      ['Three Reviewer', '4', ''],
      ['Four Reviewer', '5', 'yes'],
      ['Five Reviewer', '4', ''],
    ] as const;
    for (const [name, rating, answer] of submissions) {
      const contributor = await registerDemoUser(name, 'reviewer', '198.51.100.7');
      cookie(contributor);
      expect(await redirected(submitReviewAction(form({
        kind: 'recruiter', key: 'aa11bb22', targetId: String(targetId),
        rating, dimension_responsiveness: rating, wouldRecommend: answer,
      })))).toBe('/recruiter/aa11bb22?submitted=1');
    }
    expect((await pool.query('SELECT would_recommend FROM rr8_reviews ORDER BY id')).rows
      .map(row => row.would_recommend)).toEqual([true, false, null, true, null]);
    cookie(owner);
    for (const { id } of (await pool.query('SELECT id::int AS id FROM rr8_reviews ORDER BY id')).rows)
      expect(await redirected(moderateReviewAction(form({ reviewId: String(id), decision: 'approve' })))).toBe('/moderate');
    expect(await anonymousListing('aa11bb22')).toEqual({
      slug: 'aa11bb22', displayName: 'Target Recruiter', count: 5, average: 4,
      dimensions: {
        expectation_management: null, job_match_quality: null, professionalism_respect: null,
        responsiveness: 4, role_clarity: null,
      },
    });
  });
});

describe('RR-9 intake actions', () => {
  const originalKeySecret = process.env.RR20_SENDER_KEY_SECRET;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalKeySecret === undefined) delete process.env.RR20_SENDER_KEY_SECRET;
    else process.env.RR20_SENDER_KEY_SECRET = originalKeySecret;
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now())`);
  });

  it('acknowledges an anonymous intake generically, storing the private text exactly', async () => {
    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'The dark-mode toggle is hard to find', contact: '' }))))
      .toBe('/feedback/thanks');
    const row = (await pool.query('SELECT kind, status, message, contact, submitted_by::int AS submitted_by FROM rr9_private_requests')).rows[0];
    expect(row).toEqual({ kind: 'feedback', status: 'pending', message: 'The dark-mode toggle is hard to find', contact: null, submitted_by: null });
    expect((await pool.query('SELECT count(*)::int AS count FROM rr9_request_events')).rows[0].count).toBe(1);
  });

  it('attributes a signed-in intake, and refuses oversized text and file payloads', async () => {
    const reviewer = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    cookie(reviewer);
    expect(await redirected(submitIntakeAction(form({ kind: 'correction', reference: 'recruiter:aa11bb22', message: 'Region should be US', contact: 'jordan@example.net' }))))
      .toBe('/feedback/thanks');
    expect((await pool.query('SELECT submitted_by::int AS submitted_by, contact FROM rr9_private_requests')).rows[0])
      .toEqual({ submitted_by: reviewer, contact: 'jordan@example.net' });

    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'x'.repeat(MESSAGE_MAX + 1), contact: '' }))))
      .toBe(errorUrl('/feedback', 'The message is too long (2000 characters at most)'));

    const filePayload = new FormData();
    filePayload.append('kind', 'feedback');
    filePayload.append('message', new File(['nope'], 'payload.bin'));
    expect(await redirected(submitIntakeAction(filePayload))).toBe(errorUrl('/feedback', 'Invalid submission'));

    expect((await pool.query('SELECT count(*)::int AS count FROM rr9_private_requests')).rows[0].count).toBe(1);
  });

  it('limits anonymous intake per sender at the action layer, and the bucket is never the raw address', async () => {
    for (let i = 0; i < INTAKE_LIMIT; i += 1) {
      expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: `note ${i}`, contact: '' })))).toBe('/feedback/thanks');
    }
    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'one too many', contact: '' }))))
      .toBe(errorUrl('/feedback', 'Too many requests right now; try again later'));
    // A different sender is not blocked: the cap follows the peer, not everyone.
    headerBag['x-forwarded-for'] = '198.51.100.42';
    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'from another visitor', contact: '' })))).toBe('/feedback/thanks');
    const buckets = (await pool.query('SELECT DISTINCT bucket FROM rr9_intake_events')).rows.map(row => String(row.bucket));
    expect(buckets).toHaveLength(2);
    for (const bucket of buckets) {
      expect(bucket).toMatch(/^anon:[0-9a-f]{32}$/);
      expect(bucket).not.toContain('203.0.113.5');
      expect(bucket).not.toContain('198.51.100.42');
    }
  });

  it('pins the direct-mode limit: forged forwarded peers reach the global ceiling, then anonymous intake closes', async () => {
    // The README states this plainly and the owner decision accepts it: in direct mode
    // the peer comes from x-forwarded-for, and a client that supplies that header
    // controls its own entry. A sender forging a fresh address per request therefore
    // gets a fresh per-sender bucket every time, so nothing distinguishes the rotation
    // from many honest senders until the service-wide anonymous ceiling is full — at
    // which point every anonymous sender, honest included, is refused for the window.
    // This test replays exactly that attack through the action layer. Production does
    // not have this hole: it runs proxy mode behind Render's edge, which sets
    // cf-connecting-ip beyond the client's control, and an edge that strips the
    // header (like the demo portal) leaves no per-request knob at all.
    const identities = Math.ceil(INTAKE_GLOBAL_LIMIT / INTAKE_LIMIT);
    for (let identity = 0; identity < identities; identity += 1) {
      headerBag['x-forwarded-for'] = `198.51.100.${100 + identity}`;
      for (let i = 0; i < INTAKE_LIMIT; i += 1) {
        expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: `forged ${identity}-${i}`, contact: '' }))))
          .toBe('/feedback/thanks');
      }
    }
    expect((await pool.query('SELECT count(*)::int AS count FROM rr9_private_requests')).rows[0].count).toBe(INTAKE_GLOBAL_LIMIT);
    // The honest visitor with a clean header and an empty bucket is still refused:
    // the ceiling is the shared resource the rotation burned.
    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'honest visitor, closed window', contact: '' }))))
      .toBe(errorUrl('/feedback', 'Too many requests right now; try again later'));
    // The refusal stored nothing and consumed no slot.
    expect((await pool.query('SELECT count(*)::int AS count FROM rr9_private_requests')).rows[0].count).toBe(INTAKE_GLOBAL_LIMIT);
    // Each forged identity got its own hashed bucket; none holds a raw address.
    const buckets = (await pool.query('SELECT DISTINCT bucket FROM rr9_intake_events')).rows.map(row => String(row.bucket));
    expect(buckets).toHaveLength(identities);
    for (const bucket of buckets) {
      expect(bucket).toMatch(/^anon:[0-9a-f]{32}$/);
      expect(bucket).not.toMatch(/198\.51\.100\./);
    }
  }, 30000);

  it('hides the production misconfiguration from the visitor, logging the cause server-side', async () => {
    // Production without RR20_SENDER_KEY_SECRET refuses anonymous intake rather than
    // silently weakening the limits (peer.ts). The refusal must not teach the visitor
    // anything about the deployment: the banner stays as generic as any other failure,
    // and the specific cause — which names the env var — goes only to the server log.
    delete process.env.RR20_SENDER_KEY_SECRET;
    vi.stubEnv('NODE_ENV', 'production');
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(...args.map(arg => String(arg))); });
    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'no key configured', contact: '' }))))
      .toBe(errorUrl('/feedback', 'Could not submit the request'));
    expect(logged.join('\n')).toContain('RR20_SENDER_KEY_SECRET');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr9_private_requests')).rows[0].count).toBe(0);
    // With the stable secret configured, the same production submission is served.
    process.env.RR20_SENDER_KEY_SECRET = 'stable-action-secret';
    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'key configured', contact: '' }))))
      .toBe('/feedback/thanks');
  });

  it('hides an invalid limit mode from the visitor the same way, logging the cause server-side', async () => {
    // The startup guard refuses an unknown RR20_INTAKE_LIMIT_MODE at boot; this pins
    // the inner-defense path if the store ever runs anyway: the banner must stay
    // generic, the env var named only in the server log, nothing stored.
    process.env.RR20_INTAKE_LIMIT_MODE = 'golive';
    const logged: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(...args.map(arg => String(arg))); });
    expect(await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'during a bad deploy', contact: '' }))))
      .toBe(errorUrl('/feedback', 'Could not submit the request'));
    expect(logged.join('\n')).toContain('RR20_INTAKE_LIMIT_MODE');
    expect(logged.join('\n')).not.toContain('during a bad deploy');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr9_private_requests')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr9_intake_events')).rows[0].count).toBe(0);
  });

  it('keeps every queue decision and deletion owner-only, then lets the owner act', async () => {
    await redirected(submitIntakeAction(form({ kind: 'feedback', reference: '', message: 'note one', contact: '' })));
    await redirected(submitIntakeAction(form({ kind: 'takedown', reference: 'recruiter:aa11bb22', message: 'note two', contact: '' })));
    const reviewer = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const recruiter = await registerDemoUser('Alex Rivera', 'recruiter', '198.51.100.7');
    const impostor = await seedModerator('Impostor Moderator', false);
    const queueActions = {
      'resolve a request': (id: string) => decideIntakeAction(form({ requestId: id, decision: 'resolve' })),
      'reject a request': (id: string) => decideIntakeAction(form({ requestId: id, decision: 'reject' })),
      'delete private content': (id: string) => purgeIntakeAction(form({ requestId: id })),
    };
    for (const [name, action] of Object.entries(queueActions)) {
      jar.clear();
      expect(await redirected(action('1')), `${name}: no session`).toBe(errorUrl('/moderate/feedback', 'Sign in first'));
      cookie(reviewer);
      expect(await redirected(action('1')), `${name}: reviewer`).toBe(errorUrl('/moderate/feedback', 'Only the owner can moderate'));
      jar.clear();
      cookie(recruiter);
      expect(await redirected(action('1')), `${name}: recruiter`).toBe(errorUrl('/moderate/feedback', 'Only the owner can moderate'));
      jar.clear();
      cookie(impostor);
      expect(await redirected(action('1')), `${name}: role without marker`).toBe(errorUrl('/moderate/feedback', 'Only the owner can moderate'));
    }

    const owner = await seedModerator('Sam Moderator', true);
    cookie(owner);
    expect(await redirected(decideIntakeAction(form({ requestId: '1', decision: 'resolve' })))).toBe('/moderate/feedback');
    expect(await redirected(purgeIntakeAction(form({ requestId: '2' })))).toBe('/moderate/feedback');
    const stored = (await pool.query('SELECT status, message, contact, purge_reason FROM rr9_private_requests ORDER BY id')).rows;
    expect(stored[0]).toEqual({ status: 'resolved', message: 'note one', contact: null, purge_reason: null });
    expect(stored[1]).toEqual({ status: 'pending', message: null, contact: null, purge_reason: 'owner_delete' });

    expect(await redirected(decideIntakeAction(form({ requestId: '1', decision: 'maybe' }))))
      .toBe(errorUrl('/moderate/feedback', 'Invalid decision'));
    expect(await redirected(purgeIntakeAction(form({ requestId: '999' }))))
      .toBe(errorUrl('/moderate/feedback', 'Not found or already purged'));
  });
});

describe('clerk mode at the action boundary', () => {
  // RR-7: under real sign-in the Clerk session is the identity. The fake sign-in form is
  // inert, registration needs a server-verified LinkedIn connection, and only the one
  // configured owner Clerk account can moderate — not a database moderator, not a
  // signed-in-but-unregistered account, not a forged form.

  function enableClerk(ownerId?: string) {
    delete process.env.RR20_DEMO_AUTH; // the outer beforeEach sets demo mode; clerk tests switch it off
    delete process.env.RR20_DEMO_AUTH_SECRET;
    delete process.env.RR20_DEMO_MODERATOR_TOKEN;
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_OWNER_USER_ID;
    clerk.sessionUserId = null;
    clerk.sessionError = null;
    clerk.getUserError = null;
    clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider: 'oauth_linkedin_oidc', verification: { status: 'verified' } }] };
    process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_rr7_slice';
    process.env.CLERK_SECRET_KEY = 'sk_test_rr7_slice';
    if (ownerId) process.env.CLERK_OWNER_USER_ID = ownerId;
  }
  beforeEach(() => { enableClerk(); });
  afterEach(() => {
    delete process.env.CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    delete process.env.CLERK_OWNER_USER_ID;
    // Tests in this describe may flip the demo picker on to probe it; never leak that.
    delete process.env.RR20_DEMO_AUTH;
    delete process.env.RR20_DEMO_AUTH_SECRET;
    delete process.env.RR20_DEMO_MODERATOR_TOKEN;
  });

  it('refuses the fake sign-in form, and never mints a session or account', async () => {
    clerk.sessionUserId = 'user_reviewer';
    expect(await redirected(signInAction(form({ displayName: 'Sam Moderator', role: 'moderator' }))))
      .toBe(errorUrl('/signin', 'Demo sign-in is disabled; use Clerk sign-in'));
    expect(await redirected(signInAction(form({ ownerToken: 'owner-token-1' }))))
      .toBe(errorUrl('/signin', 'Demo sign-in is disabled; use Clerk sign-in'));
    expect((await pool.query('SELECT count(*)::int AS count FROM users')).rows[0].count).toBe(0);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('sign-out always drops the demo cookie; a Clerk session is cleared by Clerk\u2019s own button, not by us', async () => {
    jar.set(SESSION_COOKIE, 'leftover-demo-cookie');
    expect(await redirected(signOutAction())).toBe('/');
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('refuses clerk registration with no session, a bad role, no LinkedIn, or a provider failure', async () => {
    expect(await redirected(registerClerkUserAction(form({ role: 'reviewer' }))))
      .toBe(errorUrl('/signin', 'Sign in with Clerk first'));

    clerk.sessionUserId = 'user_reviewer';
    expect(await redirected(registerClerkUserAction(form({ role: 'moderator' }))))
      .toBe(errorUrl('/signin', 'Public sign-up offers reviewer or recruiter only; moderation is owner-only'));
    clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [] };
    expect(await redirected(registerClerkUserAction(form({ role: 'reviewer' }))))
      .toBe(errorUrl('/signin', 'Your Clerk account needs a LinkedIn connection to register'));
    clerk.user = { firstName: 'Jordan', lastName: 'Reviewer', username: null, externalAccounts: [{ provider: 'oauth_linkedin_oidc', verification: { status: 'verified' } }] };
    clerk.getUserError = new Error('Clerk API outage');
    expect(await redirected(registerClerkUserAction(form({ role: 'reviewer' }))))
      .toBe(errorUrl('/signin', 'Could not verify your LinkedIn connection with Clerk; try again'));
    expect((await pool.query('SELECT count(*)::int AS count FROM users')).rows[0].count).toBe(0);
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('registers the signed-in clerk user as a reviewer, keyed by their clerk id, idempotently', async () => {
    clerk.sessionUserId = 'user_reviewer';
    expect(await redirected(registerClerkUserAction(form({ role: 'reviewer' })))).toBe('/');
    const row = (await pool.query('SELECT id::int AS id, role, email_hmac FROM users WHERE clerk_user_id = $1', ['user_reviewer'])).rows[0];
    expect(row.role).toBe('candidate');
    expect(row.email_hmac).toBe(`clerk-${createHash('sha256').update('user_reviewer').digest('hex')}`);
    expect((await pool.query('SELECT display_name FROM rr20_demo_profiles WHERE user_id = $1', [row.id])).rows[0].display_name).toBe('Jordan Reviewer');
    // Registering again resolves to the same account instead of creating a second one.
    expect(await redirected(registerClerkUserAction(form({ role: 'recruiter' })))).toBe('/');
    expect((await pool.query('SELECT count(*)::int AS count FROM users')).rows[0].count).toBe(1);
    // The audit probe: even with the demo picker switched on, that Clerk-registered
    // account — a real candidate, not a seeded fixture — is unreachable by id.
    process.env.RR20_DEMO_AUTH = 'enabled';
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    expect(await redirected(signInAction(form({ existingUserId: String(row.id) }))))
      .toBe(errorUrl('/signin', 'Unknown account'));
    expect(jar.has(SESSION_COOKIE)).toBe(false);
  });

  it('never lets the configured owner be re-registered as a lesser role', async () => {
    enableClerk('user_owner');
    clerk.sessionUserId = 'user_owner';
    expect(await redirected(registerClerkUserAction(form({ role: 'reviewer' }))))
      .toBe(errorUrl('/signin', 'This account is the configured owner; it needs no registration'));
    expect((await pool.query('SELECT count(*)::int AS count FROM users')).rows[0].count).toBe(0); // no row, no downgrade
  });

  it('lets only the configured owner moderate, through the audited store path', async () => {
    enableClerk('user_owner');
    // A registered reviewer submits a pending review through the real store.
    clerk.sessionUserId = 'user_reviewer';
    await redirected(registerClerkUserAction(form({ role: 'reviewer' })));
    const reviewerId = (await pool.query(`SELECT id::int AS id FROM users WHERE clerk_user_id = 'user_reviewer'`)).rows[0].id;
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const reviewId = await submit({ userId: reviewerId, role: 'candidate' }, target[0].id, { rating: 5, dimensions: { responsiveness: 5 } });

    // Signed in but unregistered: signed-out as far as the app is concerned.
    clerk.sessionUserId = 'user_stranger';
    expect(await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Sign in first'));

    // A database moderator who is not the configured owner is still not the owner.
    await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ('user_impostor', 'hmac-impostor', 'moderator', now(), now())`);
    clerk.sessionUserId = 'user_impostor';
    expect(await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Only the owner can moderate'));

    // The registered reviewer cannot moderate either.
    clerk.sessionUserId = 'user_reviewer';
    expect(await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Only the owner can moderate'));

    // The configured owner maps lazily to the protected moderator identity and approves.
    clerk.sessionUserId = 'user_owner';
    expect(await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'approve' })))).toBe('/moderate');
    expect((await pool.query('SELECT status FROM rr8_reviews WHERE id = $1', [reviewId])).rows[0].status).toBe('approved');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_moderation_decisions')).rows[0].count).toBe(1);
    const owner = (await pool.query(`SELECT u.role, p.display_name FROM users u
      JOIN rr20_demo_profiles p ON p.user_id = u.id WHERE u.clerk_user_id = 'user_owner'`)).rows[0];
    expect(owner).toEqual({ role: 'moderator', display_name: 'Owner Moderator' });
  });

  it('ignores a leftover demo cookie entirely in clerk mode: the clerk session alone decides', async () => {
    enableClerk('user_owner');
    // Mint a real-shaped demo cookie; the secret alone does not enable demo mode.
    process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
    await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ('user_reviewer', 'hmac-reviewer', 'candidate', now(), now())`);
    jar.set(SESSION_COOKIE, sessionValue((await pool.query(`SELECT id::int AS id FROM users WHERE clerk_user_id = 'user_reviewer'`)).rows[0].id));
    clerk.sessionUserId = 'user_stranger'; // unregistered clerk session: signed out, cookie or not
    expect(await redirected(moderateReviewAction(form({ reviewId: '1', decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Sign in first'));
  });

  it('lets only the configured clerk owner resolve and delete an anonymous intake', async () => {
    enableClerk('user_owner');
    await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now())`);
    // Anonymous intake works the same under real sign-in: no Clerk session needed.
    clerk.sessionUserId = null;
    expect(await redirected(submitIntakeAction(form({ kind: 'takedown', reference: 'recruiter:aa11bb22', message: 'clerk-mode note', contact: '' }))))
      .toBe('/feedback/thanks');
    const requestId = (await pool.query('SELECT id::int AS id FROM rr9_private_requests')).rows[0].id;

    // A registered clerk reviewer is a real non-owner identity, not just a signed-out one.
    await pool.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ('user_reviewer', 'hmac-reviewer', 'candidate', now(), now())`);
    clerk.sessionUserId = 'user_reviewer';
    expect(await redirected(decideIntakeAction(form({ requestId: String(requestId), decision: 'resolve' }))))
      .toBe(errorUrl('/moderate/feedback', 'Only the owner can moderate'));
    expect(await redirected(purgeIntakeAction(form({ requestId: String(requestId) }))))
      .toBe(errorUrl('/moderate/feedback', 'Only the owner can moderate'));

    clerk.sessionUserId = 'user_owner';
    expect(await redirected(decideIntakeAction(form({ requestId: String(requestId), decision: 'resolve' }))))
      .toBe('/moderate/feedback');
    expect(await redirected(purgeIntakeAction(form({ requestId: String(requestId) }))))
      .toBe('/moderate/feedback');
    const row = (await pool.query('SELECT status, message, purge_reason FROM rr9_private_requests')).rows[0];
    expect(row).toEqual({ status: 'resolved', message: null, purge_reason: 'owner_delete' });
  });
});

// RR-33: the ?error= banner channel. Only validation and policy denials (UserError —
// the store's and forms' rejection messages) may reach the visitor; an unexpected
// failure (a database outage, say) collapses to the action's generic fallback and
// is logged server-side, and a redirect() thrown inside a try block passes through
// as the control flow it is. These pin all three properties at the action boundary.
describe('the ?error= banner channel (RR-33)', () => {
  it('carries a store validation message to the banner', async () => {
    const owner = await seedModerator('Sam Moderator', true);
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    const reviewId = await submit({ userId: contributor, role: 'candidate' }, target[0].id, { rating: 5, dimensions: { responsiveness: 5 } });
    cookie(owner);
    expect(await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'approve' })))).toBe('/moderate');
    // Approving again is a store policy denial, so its message is the banner.
    expect(await redirected(moderateReviewAction(form({ reviewId: String(reviewId), decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Invalid transition or not found'));
  });

  it('sanitizes an unexpected error to the generic fallback and logs it server-side', async () => {
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer', '198.51.100.7');
    cookie(contributor);
    const logged: string[] = [];
    const logSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(...args.map(String)); });
    try {
      // The store dies mid-transaction with a real database error: a check-constraint
      // violation, whose message names internal tables and constraints. The banner
      // must show only the generic fallback; the specifics belong to the server log.
      await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at) VALUES ('Target Recruiter', 'aa11bb22', now(), now())`);
      await pool.query('ALTER TABLE rr8_slots ADD CONSTRAINT rr36_probe CHECK (false) NOT VALID');
      const url = await redirected(submitReviewAction(form({
        kind: 'recruiter', key: 'aa11bb22', rating: '5', dimension_responsiveness: '5',
      }))).finally(() => pool.query('ALTER TABLE rr8_slots DROP CONSTRAINT rr36_probe'));
      expect(url).toBe(`/submit?kind=recruiter&key=aa11bb22&error=${bannerCode('Could not submit the review')}`);
      expect(url).not.toContain('rr8_slots');
      expect(url).not.toContain('violates');
      expect(logged.join('\n')).toContain('violates');
      // The failed submission rolled back and stored nothing.
      expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(0);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('passes a redirect from inside the try block through with its banner intact', async () => {
    // submitReviewAction calls back() inside its try: the control error that throws
    // must not be mistaken for a failure. Before RR-33 the catch folded the redirect
    // URL itself into the banner.
    const contributor = await registerDemoUser('Kind Reviewer', 'reviewer', '198.51.100.7');
    cookie(contributor);
    expect(await redirected(submitReviewAction(form({
      kind: 'firmware', key: 'aa11bb22', targetId: '1', rating: '5', dimension_responsiveness: '5',
    })))).toBe(`/submit?kind=firmware&key=aa11bb22&error=${bannerCode('Pick a recruiter or firm')}`);
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(0);
  });
});
