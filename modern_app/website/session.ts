import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import pool from '../src/lib/db';
import { UserError } from '../src/lib/user-error';
import { transaction } from '../reviews/reviews';
import { previewDemoAuthEnabled } from './preview-auth';
import { senderBucket } from './peer';

// Fake sign-in for the synthetic RR-20 demo. This is deliberately NOT an authentication
// mechanism: it only turns on with an explicit setting plus a secret, refuses production
// by default, and reaches a production runtime only behind the hosted-preview switch
// (RR20_PREVIEW_DEMO_AUTH plus the declared preview origin). Clerk handles real sign-in.
export const SESSION_COOKIE = 'rr20_demo_session';
// RR-22: public sign-up offers reviewer and recruiter only. The owner is the sole
// moderator; the one moderator identity is seeded and protected, never registered or
// selectable. The owner reaches it with a separate token, resolved server-side.
export type DemoRole = 'reviewer' | 'recruiter';
// The demo calls contributors "reviewers"; the store keeps the legacy role name 'candidate'.
export const DB_ROLE: Record<DemoRole, string> = { reviewer: 'candidate', recruiter: 'recruiter' };
export type SessionUser = { userId: number; role: string; displayName: string; clerkUserId?: string };
// The demo owner token: the only path to the protected moderator identity. Configure it
// per run (the provisioner does not pick it); without it, moderation is unreachable.
export const MODERATOR_TOKEN_ENV = 'RR20_DEMO_MODERATOR_TOKEN';

export function authStatus() {
  const configured = process.env.RR20_DEMO_AUTH === 'enabled';
  const secret = !!process.env.RR20_DEMO_AUTH_SECRET;
  const production = process.env.NODE_ENV === 'production';
  return {
    configured,
    production,
    // Sign-in works only with the setting and the secret — outside production always,
    // and in production only behind the hosted-preview switch (RR-23), which the
    // startup guard also enforces: switch plus declared preview origin.
    enabled: configured && secret && (!production || previewDemoAuthEnabled()),
  };
}

export function sessionValue(userId: number) {
  const secret = process.env.RR20_DEMO_AUTH_SECRET;
  if (!secret) throw new Error('RR20_DEMO_AUTH_SECRET is required for demo sessions');
  const value = String(userId);
  return `${value}.${createHmac('sha256', secret).update(value).digest('hex')}`;
}

export function parseSessionValue(raw: string): number | null {
  const secret = process.env.RR20_DEMO_AUTH_SECRET;
  if (!secret) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 1 || dot === raw.length - 1) return null;
  const value = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(value).digest('hex');
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  const userId = Number(value);
  return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
}

// Resolve a session to a live user; the role always comes from the database, never the cookie.
export async function resolveSession(raw: string | undefined): Promise<SessionUser | null> {
  if (!authStatus().enabled || !raw) return null;
  const userId = parseSessionValue(raw);
  if (!userId) return null;
  const result = await pool.query(`SELECT u.id::int AS user_id, u.role, p.display_name
    FROM users u LEFT JOIN rr20_demo_profiles p ON p.user_id = u.id WHERE u.id = $1`, [userId]);
  if (!result.rowCount) return null;
  return { userId: result.rows[0].user_id, role: result.rows[0].role, displayName: result.rows[0].display_name ?? `user ${result.rows[0].user_id}` };
}

// RR-33: demo sign-up is rate limited per sender. Without it, a script could mint
// unlimited demo accounts and use each one's own intake, review and claim limits to
// flood the owner's queues. The bucket is the same keyed hash of the peer address that
// anonymous intake uses (peer.ts), under its own prefix, counted in the shared limiter
// table over the same rolling window.
export const SIGNUP_LIMIT = 5;
export const SIGNUP_WINDOW_HOURS = 24;

export async function registerDemoUser(displayName: string, role: DemoRole, peer: string) {
  if (!authStatus().enabled) throw new UserError('Sign-in is disabled');
  if (role !== 'reviewer' && role !== 'recruiter')
    throw new UserError('Public sign-up offers reviewer or recruiter only; moderation is owner-only');
  const name = displayName.trim().slice(0, 60);
  if (!name) throw new UserError('A display name is required');
  const bucket = `signup:${senderBucket(peer)}`;
  return transaction(async client => {
    // Serialize count-then-insert per sender, as intake does, so concurrent sign-ups
    // from one sender cannot each read a sub-limit count.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [bucket]);
    const rate = await client.query(
      `SELECT count(*)::int AS count FROM rr9_intake_events
       WHERE bucket = $1 AND created_at > clock_timestamp() - ($2 || ' hours')::interval`,
      [bucket, SIGNUP_WINDOW_HOURS]
    );
    if (rate.rows[0].count >= SIGNUP_LIMIT) throw new UserError('Too many new accounts from here right now; try again later or pick a fixture persona');
    await client.query('INSERT INTO rr9_intake_events (bucket) VALUES ($1)', [bucket]);
    await client.query(`DELETE FROM rr9_intake_events WHERE created_at < clock_timestamp() - interval '1 day'`);
    const user = await client.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ($1, $2, $3, now(), now()) RETURNING id::int`,
      [`demo-user_${randomBytes(8).toString('hex')}`, `demo-${randomBytes(16).toString('hex')}`, DB_ROLE[role]]);
    await client.query('INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, $2)', [user.rows[0].id, name]);
    return user.rows[0].id;
  });
}

// The one configured owner-moderator identity (RR-22). Authorization checks this row
// server-side; a moderator database role alone is never enough.
export async function ownerModeratorId(): Promise<number | null> {
  const { rows } = await pool.query('SELECT user_id::int AS user_id FROM rr20_demo_owner_moderator LIMIT 1');
  return rows.length ? Number(rows[0].user_id) : null;
}

export function ownerTokenMatches(candidate: string): boolean {
  const expected = process.env[MODERATOR_TOKEN_ENV];
  if (!expected || !candidate) return false;
  // Compare digests, so the check is constant-shape and never leaks the token or its length.
  return timingSafeEqual(createHash('sha256').update(candidate, 'utf8').digest(),
    createHash('sha256').update(expected, 'utf8').digest());
}

export async function isOwnerModerator(user: SessionUser): Promise<boolean> {
  return user.role === 'moderator' && (await ownerModeratorId()) === user.userId;
}

// Owner-only sign-in (RR-22): the token resolves server-side to the configured identity;
// the user id never comes from the client. Same fake-sign-in contract as the public path:
// it works only with the demo setting, secret and token — and in production only behind
// the hosted-preview switch (RR-23).
// RR-36: wrong owner tokens are counted per sender. Past the limit, every attempt from
// that sender is refused for the window, the right token included, so the token
// cannot be guessed online. Counted in the shared limiter table, like sign-up.
export const OWNER_ATTEMPT_LIMIT = 5;
export const OWNER_ATTEMPT_WINDOW_MINUTES = 60;

export async function ownerSignIn(token: string, peer: string): Promise<number> {
  if (!authStatus().enabled) throw new UserError('Sign-in is disabled');
  const bucket = `owner-fail:${senderBucket(peer)}`;
  // Count, compare and record under one per-sender lock, so a parallel burst cannot
  // read the same sub-limit count. The failure row must commit, so the transaction
  // returns the outcome and the refusal is thrown after it.
  const outcome = await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [bucket]);
    const failures = await client.query(
      `SELECT count(*)::int AS count FROM rr9_intake_events
       WHERE bucket = $1 AND created_at > clock_timestamp() - ($2 || ' minutes')::interval`, [bucket, OWNER_ATTEMPT_WINDOW_MINUTES]);
    if (failures.rows[0].count >= OWNER_ATTEMPT_LIMIT) return 'locked';
    if (ownerTokenMatches(token)) return 'ok';
    await client.query('INSERT INTO rr9_intake_events (bucket) VALUES ($1)', [bucket]);
    return 'wrong';
  });
  if (outcome === 'locked') throw new UserError('Too many owner sign-in attempts; try again later');
  if (outcome === 'wrong') throw new UserError('That is not the owner token for this demo');
  const userId = await ownerModeratorId();
  if (userId === null) throw new UserError('No owner moderator is configured for this demo');
  return userId;
}

export type DemoAccount = { userId: number; displayName: string; role: string };
// Fixture personas for the demo walkthrough. Only rows the provisioner (or the reseed
// script) marked as fixture are listed: an account created through the sign-up form
// belongs to whoever made it and never appears in the picker. Only reviewer and
// recruiter accounts are ever listed: the owner moderator is not selectable (RR-22).
export async function demoAccounts(): Promise<DemoAccount[]> {
  if (!authStatus().enabled) return [];
  const result = await pool.query(`SELECT u.id::int AS user_id, u.role, p.display_name
    FROM users u JOIN rr20_demo_profiles p ON p.user_id = u.id
    WHERE p.fixture AND u.role IN ('candidate', 'recruiter') ORDER BY u.role, u.id LIMIT 50`);
  return result.rows.map((row: { user_id: number; role: string; display_name: string }) =>
    ({ userId: row.user_id, role: row.role, displayName: row.display_name }));
}
