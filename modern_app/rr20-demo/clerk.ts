import { createHash } from 'node:crypto';
import pool from '../src/lib/db';
import { transaction } from '../rr8/reviews';
import { auth, clerkClient } from '@clerk/nextjs/server';
import { authStatus, DB_ROLE, type DemoRole, type SessionUser } from './session';
import { clerkConfigured, ownerClerkUserId } from './clerk-keys';

// RR-7: real Clerk sign-in beside the fake demo path. Clerk is the only source of
// identity: the session is validated server-side by auth() (clerkMiddleware), the
// LinkedIn eligibility comes from Clerk's Backend API, and the internal account is a
// stable users row keyed by the unique clerk_user_id. Nothing client-supplied — role,
// email, user id or demo token — can reach the moderator identity: the owner is the one
// server-configured CLERK_OWNER_USER_ID. Every failure path fails closed.

export type AuthMode = 'demo' | 'clerk' | 'off';
// Exactly one auth mode is active. The demo path can never enable in production
// (authStatus().enabled is false there), so production is either real Clerk or nothing.
export function authMode(): AuthMode {
  if (authStatus().enabled) return 'demo';
  return clerkConfigured() ? 'clerk' : 'off';
}

// Read the Clerk session, trusting only what Clerk verified. Any Clerk error — a stale
// or forged token, provider outage, misconfigured middleware — resolves to signed-out.
export async function clerkAuth(): Promise<{ userId: string | null; sessionId: string | null }> {
  try {
    const session = await auth();
    return { userId: session.userId ?? null, sessionId: session.sessionId ?? null };
  } catch (error) {
    console.error('RR-7: Clerk session resolution failed; treating the visitor as signed out (fail closed)');
    if (error instanceof Error && process.env.NODE_ENV !== 'production') console.error(`  ${error.message}`);
    return { userId: null, sessionId: null };
  }
}

async function userRowFor(clerkUserId: string): Promise<SessionUser | null> {
  const result = await pool.query(`SELECT u.id::int AS user_id, u.role, p.display_name
    FROM users u LEFT JOIN rr20_demo_profiles p ON p.user_id = u.id WHERE u.clerk_user_id = $1`, [clerkUserId]);
  if (!result.rowCount) return null;
  const row = result.rows[0];
  return { userId: row.user_id, role: row.role, displayName: row.display_name ?? `user ${row.user_id}`, clerkUserId };
}

// The one configured owner maps to the protected moderator identity on first sign-in.
// Server-side only, keyed by the environment value: no surface can name or select it.
// Idempotent by the unique clerk_user_id, so concurrent first requests map once.
async function ensureOwnerRow(clerkUserId: string): Promise<void> {
  await transaction(async client => {
    await client.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ($1, $2, 'moderator', now(), now()) ON CONFLICT (clerk_user_id) DO NOTHING`,
      [clerkUserId, `clerk-${createHash('sha256').update(clerkUserId).digest('hex')}`]);
    await client.query(`INSERT INTO rr20_demo_profiles (user_id, display_name)
      SELECT id, 'Owner Moderator' FROM users WHERE clerk_user_id = $1 ON CONFLICT (user_id) DO NOTHING`, [clerkUserId]);
  });
}

// Resolve the Clerk session to the app account. A signed-in but unregistered Clerk user
// resolves to null: registration (below) is the only path to a reviewer/recruiter row.
export async function resolveClerkSession(): Promise<SessionUser | null> {
  if (authMode() !== 'clerk') return null;
  const { userId } = await clerkAuth();
  if (!userId) return null;
  const existing = await userRowFor(userId);
  if (existing) return existing;
  if (userId === ownerClerkUserId()) {
    await ensureOwnerRow(userId);
    return userRowFor(userId);
  }
  return null;
}

// Owner gate under real sign-in: the session's Clerk id must equal the configured owner,
// and the mapped row must still hold the moderator role. Missing configuration denies.
export function isClerkOwner(user: SessionUser): boolean {
  if (authMode() !== 'clerk') return false;
  const owner = ownerClerkUserId();
  return !!owner && user.clerkUserId === owner && user.role === 'moderator';
}

const LINKEDIN_PROVIDERS = ['linkedin', 'linkedin_oidc'];

// Register the signed-in Clerk user as a reviewer or recruiter. RR-7 policy: both roles
// require a LinkedIn connection on the Clerk account, verified server-side; a provider
// failure refuses registration instead of skipping the check.
export async function registerClerkUser(role: DemoRole): Promise<number> {
  if (authMode() !== 'clerk') throw new Error('Clerk sign-in is not active in this mode');
  const { userId } = await clerkAuth();
  if (!userId) throw new Error('Sign in with Clerk first');
  // The public registration path can never create or touch the owner identity: the
  // configured owner's moderator row appears only through the session mapping. Without
  // this guard a first-time owner registering as a reviewer would lock themselves out
  // of the owner gate with a candidate row.
  if (userId === ownerClerkUserId()) throw new Error('This account is the configured owner; it needs no registration');
  if (role !== 'reviewer' && role !== 'recruiter')
    throw new Error('Public sign-up offers reviewer or recruiter only; moderation is owner-only');
  let displayName = '';
  let linkedIn = false;
  try {
    const user = await (await clerkClient()).users.getUser(userId);
    linkedIn = (user.externalAccounts ?? []).some(account => LINKEDIN_PROVIDERS.includes(account.provider));
    displayName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.username || '';
  } catch (error) {
    console.error('RR-7: Clerk user lookup failed; refusing registration (fail closed)');
    if (error instanceof Error && process.env.NODE_ENV !== 'production') console.error(`  ${error.message}`);
    throw new Error('Could not verify your LinkedIn connection with Clerk; try again');
  }
  if (!linkedIn) throw new Error('Your Clerk account needs a LinkedIn connection to register');
  const name = (displayName || `Clerk user ${userId.slice(-8)}`).slice(0, 60);
  return transaction(async client => {
    const inserted = await client.query(`INSERT INTO users (clerk_user_id, email_hmac, role, created_at, updated_at)
      VALUES ($1, $2, $3, now(), now()) ON CONFLICT (clerk_user_id) DO NOTHING RETURNING id::int`,
      [userId, `clerk-${createHash('sha256').update(userId).digest('hex')}`, DB_ROLE[role]]);
    // Already registered (or the configured owner): resolve to the existing row.
    const id = inserted.rowCount
      ? inserted.rows[0].id
      : (await client.query('SELECT id::int AS id FROM users WHERE clerk_user_id = $1', [userId])).rows[0].id;
    await client.query('INSERT INTO rr20_demo_profiles (user_id, display_name) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING', [id, name]);
    return id;
  });
}
