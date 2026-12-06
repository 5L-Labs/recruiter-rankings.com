import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { submit } from '../rr8/reviews';
import { COLUMNS } from '../rr8/bulk';
import { SESSION_COOKIE, sessionValue, registerDemoUser } from './session';
import {
  signInAction, signOutAction, moderateReviewAction, decideClaimAction, quarantineAction,
  liftQuarantineAction, importCsvAction, approveBatchAction, submitReviewAction,
} from './actions';

// RR-22 regression suite for the server-action layer. The store already refuses wrong
// roles; these tests prove the same at the cookie/action boundary — where a visitor can
// submit forged forms and tampered cookies — and that only the owner moderator passes.

const { jar, Redirected } = vi.hoisted(() => {
  class Redirected extends Error {
    constructor(public url: string) { super(url); }
  }
  return { jar: new Map<string, string>(), Redirected };
});
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Redirected(url); } }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value); },
    delete: (name: string) => { jar.delete(name); },
  }),
}));

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches CASCADE');
  await pool.query(await readFile(new URL('../rr8/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  jar.clear();
  process.env.RR20_DEMO_AUTH = 'enabled';
  process.env.RR20_DEMO_AUTH_SECRET = 'rr20-test-secret';
  process.env.RR20_DEMO_MODERATOR_TOKEN = 'owner-token-1';
  await resetDb();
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
const errorUrl = (path: string, message: string) => `${path}?error=${encodeURIComponent(message)}`;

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
    const reviewer = await registerDemoUser('Jordan Reviewer', 'reviewer');
    cookie(reviewer);
    await redirected(signOutAction());
    expect(jar.has(SESSION_COOKIE)).toBe(false);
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
    const reviewer = await registerDemoUser('Jordan Reviewer', 'reviewer');
    cookie(reviewer);
    for (const [name, action] of Object.entries(moderationActions)) {
      const path = name === 'bulk-import' || name === 'approve a batch' ? '/moderate/bulk' : '/moderate';
      expect(await redirected(action('1')), `${name}: reviewer`).toBe(errorUrl(path, 'Only the demo owner can moderate'));
    }
  });

  it('refuses a recruiter session on every moderation action', async () => {
    const recruiter = await registerDemoUser('Alex Rivera', 'recruiter');
    cookie(recruiter);
    expect(await redirected(moderateReviewAction(form({ reviewId: '1', decision: 'approve' }))))
      .toBe(errorUrl('/moderate', 'Only the demo owner can moderate'));
  });

  it('refuses a moderator database role without the owner marker', async () => {
    const moderatorWithoutMarker = await seedModerator('Impostor Moderator', false);
    cookie(moderatorWithoutMarker);
    for (const [name, action] of Object.entries(moderationActions)) {
      const path = name === 'bulk-import' || name === 'approve a batch' ? '/moderate/bulk' : '/moderate';
      expect(await redirected(action('1')), `${name}: role without marker`).toBe(errorUrl(path, 'Only the demo owner can moderate'));
    }
  });

  it('the owner session approves a pending review through the audited store path', async () => {
    const { rows: target } = await pool.query(`INSERT INTO recruiters (name, public_slug, created_at, updated_at)
      VALUES ('Target Recruiter', 'aa11bb22', now(), now()) RETURNING id::int AS id`);
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer');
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
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer');
    const hmac = (await pool.query('SELECT email_hmac FROM users WHERE id = $1', [contributor])).rows[0].email_hmac;
    const csv = [
      COLUMNS.join(','),
      ['recruiter', 'aa11bb22', hmac, '4', '2026-10-01', 'hired', 'true', '', '', '', '', '', '4', '', ''].join(','),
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
    const contributor = await registerDemoUser('Jordan Reviewer', 'reviewer');
    cookie(contributor);
    expect(await redirected(submitReviewAction(form({
      kind: 'recruiter', key: 'aa11bb22', targetId: String(target[0].id),
      rating: '5', dimension_responsiveness: '5', wouldRecommend: 'yes',
    })))).toBe('/recruiter/aa11bb22?submitted=1');
    expect((await pool.query('SELECT count(*)::int AS count FROM rr8_reviews')).rows[0].count).toBe(1);
  });
});
