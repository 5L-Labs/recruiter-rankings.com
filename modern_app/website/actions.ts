'use server';

import { cookies, headers } from 'next/headers';
import { redirect, unstable_rethrow } from 'next/navigation';
import pool from '../src/lib/db';
import { UserError } from '../src/lib/user-error';
import { SESSION_COOKIE, sessionValue, registerDemoUser, ownerSignIn, authStatus, type DemoRole, type SessionUser } from './session';
import { resolveAppSession, isAppOwnerModerator, registerClerkUser } from './app-auth';
import { clerkConfigured } from './clerk-keys';
import { registerRecruiterListing, decideClaim, REGIONS } from './claims';
import { submit, submitFirm, moderate, type Rating, type Actor } from '../reviews/reviews';
import { DIMENSIONS } from '../reviews/categories';
import { quarantine, liftQuarantine } from '../reviews/quarantine';
import { submitReply, moderateReply, type ReplyAction } from '../reviews/replies';
import { importCsv, approveAllFromBatch, type ImportReport } from '../reviews/bulk';
import { submitIntake, decideIntake, purgeIntake, InvalidIntakeLimitModeError } from './intake';
import { peerFromHeaders, MissingSenderSecretError } from './peer';
import { safeNextPath } from './app/origin';
import { bannerCode } from './banners';

// Every action re-resolves the session — Clerk first, then the demo cookie, whichever
// path is live — and lets the store enforce roles and invariants. Errors surface as
// short banners via ?error=; redirect() throws and the never-returning back() keeps the
// flow readable.

async function currentUser(): Promise<SessionUser | null> {
  return resolveAppSession();
}

function storeActor(user: SessionUser): Actor {
  return { userId: user.userId, role: user.role === 'moderator' ? 'moderator' : 'candidate' };
}

function back(path: string, error?: string): never {
  redirect(error ? `${path}${path.includes('?') ? '&' : '?'}error=${bannerCode(error)}` : path);
}

// The banner channel (RR-33): only validation and policy denials (UserError — the
// store's and forms' rejection messages) reach the visitor as an ?error= banner.
// Anything else is unexpected: log it server-side and show the action's generic
// fallback, so internals (env vars, database errors, provider outages) never
// leak into a redirect URL. A redirect() from inside a try block is a control
// flow, not a failure: unstable_rethrow passes it through untouched.
function bannerMessage(error: unknown, fallback: string): string {
  unstable_rethrow(error);
  if (error instanceof UserError) return error.message;
  console.error(`server action failed unexpectedly: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  return fallback;
}

// Where to send the visitor after sign-in: same-site paths only (see safeNextPath).
function safeNext(raw: FormDataEntryValue | null): string {
  return safeNextPath(typeof raw === 'string' ? raw : null);
}

async function requireUser(path: string, roles?: string[]): Promise<SessionUser> {
  const user = await currentUser();
  if (!user) back(path, 'Sign in first');
  if (roles && !roles.includes(user.role)) back(path, 'Your account cannot do that');
  return user;
}

// RR-22/RR-7: moderation is owner-only. Either sign-in path can authorize the owner: the
// seeded demo marker identity, or the one configured owner Clerk account. A database
// moderator role without the owner gate is not enough on either path.
async function requireOwnerModerator(path: string): Promise<SessionUser> {
  const user = await currentUser();
  if (!user) back(path, 'Sign in first');
  if (!(await isAppOwnerModerator(user))) back(path, 'Only the owner can moderate');
  return user;
}

function numberField(form: FormData, name: string): number {
  const value = Number(form.get(name));
  if (!Number.isSafeInteger(value) || value <= 0) throw new UserError(`Invalid ${name}`);
  return value;
}

export async function signInAction(form: FormData) {
  const next = safeNext(form.get('next'));
  // Error banners return to the sign-in page with the destination preserved for a retry.
  const path = next ? `/signin?next=${encodeURIComponent(next)}` : '/signin';
  // The fake sign-in form exists only on the demo path. Under real Clerk-only sign-in
  // this action is inert, so a forged POST can never mint a demo session or pick a
  // seeded account.
  if (!authStatus().enabled) back(path, 'Demo sign-in is disabled; use Clerk sign-in');
  // Owner-only access (RR-22): the token resolves server-side to the configured identity.
  // It never accepts an account id, a role or a name from the client.
  const ownerToken = form.get('ownerToken');
  if (typeof ownerToken === 'string' && ownerToken !== '') {
    let userId: number;
    try {
      userId = await ownerSignIn(ownerToken, peerFromHeaders(await headers()));
    } catch (error) {
      back(path, bannerMessage(error, 'Owner sign-in failed'));
    }
    (await cookies()).set(SESSION_COOKIE, sessionValue(userId), { httpOnly: true, sameSite: 'lax', path: '/' });
    redirect(next || '/');
  }
  const existing = form.get('existingUserId');
  let userId: number;
  if (typeof existing === 'string' && existing !== '') {
    const candidateId = Number(existing);
    if (!Number.isSafeInteger(candidateId) || candidateId <= 0) back(path, 'Unknown account');
    // Server-side check: only a seeded fixture persona with a pickable role can be
    // picked. A form-registered or Clerk-registered account — same roles, never a
    // fixture — and the protected owner moderator are all unreachable through account
    // selection or an id (RR-22, RR-10 audit).
    const found = await pool.query(
      `SELECT u.role FROM users u JOIN rr20_demo_profiles p ON p.user_id = u.id
       WHERE u.id = $1 AND p.fixture`, [candidateId]);
    if (!found.rowCount || !['candidate', 'recruiter'].includes(String(found.rows[0].role))) back(path, 'Unknown account');
    userId = candidateId;
  } else {
    const displayName = String(form.get('displayName') ?? '');
    const role = String(form.get('role') ?? '') as DemoRole;
    if (role !== 'reviewer' && role !== 'recruiter') back(path, 'Public sign-up offers reviewer or recruiter only');
    try {
      userId = await registerDemoUser(displayName, role, peerFromHeaders(await headers()));
    } catch (error) {
      back(path, bannerMessage(error, 'Could not create the account'));
    }
  }
  (await cookies()).set(SESSION_COOKIE, sessionValue(userId), { httpOnly: true, sameSite: 'lax', path: '/' });
  redirect(next || '/');
}

export async function signOutAction() {
  // Drops the demo cookie (a Clerk session is cleared by Clerk's own SignOutButton,
  // which the header renders for Clerk-signed-in users; this action never touches it).
  (await cookies()).delete(SESSION_COOKIE);
  redirect('/');
}

// RR-7 registration under real sign-in: the Clerk session is the identity; the form
// contributes only the reviewer/recruiter choice. LinkedIn eligibility is verified
// server-side against Clerk before any account row is created.
export async function registerClerkUserAction(form: FormData) {
  const next = safeNext(form.get('next'));
  const path = next ? `/signin?next=${encodeURIComponent(next)}` : '/signin';
  if (!clerkConfigured()) back(path, 'Clerk sign-in is not configured in this environment');
  const role = String(form.get('role') ?? '') as DemoRole;
  try {
    await registerClerkUser(role);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not register the account'));
  }
  redirect(next || '/');
}

export async function registerRecruiterAction(form: FormData) {
  const path = '/register/recruiter';
  const user = await requireUser(path, ['recruiter']);
  const region = String(form.get('region') ?? '');
  if (!(REGIONS as readonly string[]).includes(region)) back(path, 'Pick a region');
  const firmIdRaw = String(form.get('firmId') ?? '');
  let slug: string;
  try {
    ({ slug } = await registerRecruiterListing({
      user,
      name: String(form.get('name') ?? ''),
      region,
      firmId: firmIdRaw ? numberField(form, 'firmId') : undefined,
      firmName: firmIdRaw ? undefined : String(form.get('firmName') ?? ''),
      linkedinUrl: String(form.get('linkedinUrl') ?? ''),
    }));
  } catch (error) {
    back(path, bannerMessage(error, 'Could not register the listing'));
  }
  redirect(`/recruiter/${encodeURIComponent(slug)}?registered=1`);
}

export async function decideClaimAction(form: FormData) {
  const path = '/moderate';
  const user = await requireOwnerModerator(path);
  const decision = String(form.get('decision') ?? '');
  if (decision !== 'approve' && decision !== 'reject') back(path, 'Invalid decision');
  try {
    await decideClaim(user, numberField(form, 'claimId'), decision);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not decide the claim'));
  }
  back(path);
}

// RR-24: a blank "Would you recommend?" means the reviewer skipped the question, so it
// is stored unanswered (null) — never as "No". Only yes/no are answers; any other value
// is a tampered form and is rejected server-side before it reaches the store.
function wouldRecommendFrom(form: FormData): boolean | undefined {
  const value = form.get('wouldRecommend');
  if (value === null) return undefined;
  if (typeof value !== 'string') throw new UserError('Invalid recommendation');
  if (value === '') return undefined;
  if (value === 'yes') return true;
  if (value === 'no') return false;
  throw new UserError('Invalid recommendation');
}

// RR-32: the form's month input (type="month") submits YYYY-MM, but the store
// wants a real date — a bare month maps to its first day, landing in the same
// quarter either way. A full YYYY-MM-DD (what the same control's text fallback
// submits, or the old date input) passes through unchanged, and the store's
// strict date validation still rejects everything else.
function occurredFrom(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  return /^\d{4}-\d{2}$/.test(value) ? `${value}-01` : value;
}

function ratingFrom(form: FormData): Rating {
  // RR-26: only categories on the one list (reviews/categories.json) are read;
  // injected `dimension_*` fields for anything else are ignored here and would
  // be rejected by the store anyway.
  const dimensions: Record<string, number> = {};
  for (const [key, value] of form.entries())
    if (key.startsWith('dimension_') && DIMENSIONS.includes(key.slice('dimension_'.length)) &&
        value !== '' && Number.isInteger(Number(value)))
      dimensions[key.slice('dimension_'.length)] = Number(value);
  return {
    rating: Number(form.get('rating')),
    dimensions,
    occurredAt: occurredFrom(String(form.get('occurredAt') ?? '')),
    outcome: String(form.get('outcome') ?? '') || undefined,
    wouldRecommend: wouldRecommendFrom(form),
  };
}

export async function submitReviewAction(form: FormData) {
  const kind = String(form.get('kind') ?? '');
  const key = String(form.get('key') ?? '');
  const path = `/submit?kind=${encodeURIComponent(kind)}&key=${encodeURIComponent(key)}`;
  const user = await requireUser(path, ['candidate']);
  // RR-36: the target comes from kind and key, the same values the redirect and the
  // page use, never from a client-supplied id, so a forged form cannot land a review
  // on a different listing than the one shown.
  if (kind !== 'recruiter' && kind !== 'firm') back(path, 'Pick a recruiter or firm');
  const found = kind === 'recruiter'
    ? await pool.query('SELECT id::int AS id FROM recruiters WHERE public_slug = $1', [key])
    : /^\d{1,15}$/.test(key) ? await pool.query('SELECT id::int AS id FROM companies WHERE id = $1', [Number(key)]) : { rows: [] };
  if (!found.rows.length) back(path, 'That listing does not exist');
  const targetId = Number(found.rows[0].id);
  try {
    if (kind === 'recruiter') await submit(storeActor(user), targetId, ratingFrom(form));
    else await submitFirm(storeActor(user), targetId, ratingFrom(form));
  } catch (error) {
    back(path, bannerMessage(error, 'Could not submit the review'));
  }
  redirect(`${kind === 'firm' ? `/firm/${encodeURIComponent(key)}` : `/recruiter/${encodeURIComponent(key)}`}?submitted=1`);
}

export async function moderateReviewAction(form: FormData) {
  const path = '/moderate';
  const user = await requireOwnerModerator(path);
  const decision = String(form.get('decision') ?? '');
  if (decision !== 'approve' && decision !== 'remove') back(path, 'Invalid decision');
  try {
    await moderate(storeActor(user), numberField(form, 'reviewId'), decision);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not moderate the review'));
  }
  back(path);
}

// RR-15: the verified listing owner answers approved feedback about their own listing.
// The action contributes identity only; role, ownership and the approved-feedback rule
// are re-derived in the store. The form carries the row's opaque reference (not a
// review id) and one of the three fixed response types — an enum, never free text —
// so a response can never quote or identify the private experience it answers.
export async function submitReplyAction(form: FormData) {
  const slug = String(form.get('slug') ?? '');
  const path = slug ? `/recruiter/${encodeURIComponent(slug)}` : '/';
  const user = await requireUser(path, ['recruiter']);
  try {
    await submitReply({ userId: user.userId }, String(form.get('token') ?? ''), String(form.get('kind') ?? ''));
  } catch (error) {
    back(path, bannerMessage(error, 'Could not submit the response'));
  }
  redirect(`${path}?replied=1`);
}

export async function moderateReplyAction(form: FormData) {
  const path = '/moderate';
  const user = await requireOwnerModerator(path);
  const decision = String(form.get('decision') ?? '') as ReplyAction;
  if (!['approve', 'hide', 'unhide', 'remove'].includes(decision)) back(path, 'Invalid decision');
  try {
    await moderateReply(storeActor(user), numberField(form, 'replyId'), decision);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not moderate the response'));
  }
  back(path);
}

export async function quarantineAction(form: FormData) {
  const path = '/moderate';
  const user = await requireOwnerModerator(path);
  const reason = String(form.get('reason') ?? '').trim().slice(0, 300);
  if (!reason) back(path, 'A reason is required to quarantine a contributor');
  try {
    await quarantine(storeActor(user), numberField(form, 'userId'), reason);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not quarantine the contributor'));
  }
  back(path);
}

export async function liftQuarantineAction(form: FormData) {
  const path = '/moderate';
  const user = await requireOwnerModerator(path);
  try {
    await liftQuarantine(storeActor(user), numberField(form, 'userId'));
  } catch (error) {
    back(path, bannerMessage(error, 'Could not lift the quarantine'));
  }
  back(path);
}

export async function importCsvAction(form: FormData) {
  const path = '/moderate/bulk';
  const user = await requireOwnerModerator(path);
  const file = form.get('csv');
  if (!(file instanceof File) || file.size === 0) back(path, 'Choose a CSV file first');
  let csv: string;
  try {
    csv = await file.text();
  } catch {
    back(path, 'Could not read the file');
  }
  let report: ImportReport;
  try {
    report = await importCsv(storeActor(user), file.name, csv);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not import the file'));
  }
  redirect(`${path}?batch=${report.batchId}`);
}

export async function approveBatchAction(form: FormData) {
  const path = '/moderate/bulk';
  const user = await requireOwnerModerator(path);
  let batchId: number;
  try {
    batchId = numberField(form, 'batchId');
    await approveAllFromBatch(storeActor(user), batchId);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not approve the batch'));
  }
  redirect(`${path}?batch=${batchId}`);
}

// RR-9: private feedback, correction and takedown intake. Public and anonymous: the
// form collects only the kind, an optional listing reference, a message and an optional
// contact, and the acknowledgement is generic for everyone — no receipt, no echo.
export async function submitIntakeAction(form: FormData) {
  const path = '/feedback';
  const user = await currentUser();
  try {
    await submitIntake({
      user,
      peer: peerFromHeaders(await headers()),
      kind: form.get('kind'),
      reference: form.get('reference'),
      message: form.get('message'),
      contact: form.get('contact'),
    });
  } catch (error) {
    // A misconfigured production deployment is for the operator, not the visitor: the
    // banner stays generic and the specific cause (which names the missing env var)
    // goes to the server log only. Like the rate-limit refusal, the visitor learns
    // nothing about which check tripped or how the deployment is configured.
    if (error instanceof MissingSenderSecretError || error instanceof InvalidIntakeLimitModeError) {
      console.error(`anonymous intake refused: ${error.message}`);
      back(path, 'Could not submit the request');
    }
    back(path, bannerMessage(error, 'Could not submit the request'));
  }
  redirect('/feedback/thanks');
}

// RR-9 queue management, owner-only like every moderation action.
export async function decideIntakeAction(form: FormData) {
  const path = '/moderate/feedback';
  const user = await requireOwnerModerator(path);
  const decision = String(form.get('decision') ?? '');
  if (decision !== 'resolve' && decision !== 'reject') back(path, 'Invalid decision');
  try {
    await decideIntake(user, numberField(form, 'requestId'), decision);
  } catch (error) {
    back(path, bannerMessage(error, 'Could not decide the request'));
  }
  back(path);
}

// RR-9 content deletion: private text goes away, the tombstone facts stay.
export async function purgeIntakeAction(form: FormData) {
  const path = '/moderate/feedback';
  const user = await requireOwnerModerator(path);
  try {
    await purgeIntake(user, numberField(form, 'requestId'));
  } catch (error) {
    back(path, bannerMessage(error, 'Could not delete the private content'));
  }
  back(path);
}