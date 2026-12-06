'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import pool from '../src/lib/db';
import { SESSION_COOKIE, sessionValue, resolveSession, registerDemoUser, ownerSignIn, isOwnerModerator, type DemoRole, type SessionUser } from './session';
import { registerRecruiterListing, decideClaim, REGIONS } from './claims';
import { submit, submitFirm, moderate, type Rating, type Actor } from '../rr8/reviews';
import { quarantine, liftQuarantine } from '../rr8/quarantine';
import { importCsv, approveAllFromBatch, type ImportReport } from '../rr8/bulk';

// Every action re-resolves the session from the cookie and lets the store enforce roles
// and invariants. Errors surface as short banners via ?error=; redirect() throws and the
// never-returning back() keeps the flow readable.

async function currentUser(): Promise<SessionUser | null> {
  return resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
}

function storeActor(user: SessionUser): Actor {
  return { userId: user.userId, role: user.role === 'moderator' ? 'moderator' : 'candidate' };
}

function back(path: string, error?: string): never {
  redirect(error ? `${path}${path.includes('?') ? '&' : '?'}error=${encodeURIComponent(error)}` : path);
}

async function requireUser(path: string, roles?: string[]): Promise<SessionUser> {
  const user = await currentUser();
  if (!user) back(path, 'Sign in first');
  if (roles && !roles.includes(user.role)) back(path, 'Your account cannot do that');
  return user;
}

// RR-22: moderation is owner-only. The session must resolve to the single configured
// owner-moderator identity; a moderator database role without that marker is not enough.
async function requireOwnerModerator(path: string): Promise<SessionUser> {
  const user = await currentUser();
  if (!user) back(path, 'Sign in first');
  if (!(await isOwnerModerator(user))) back(path, 'Only the demo owner can moderate');
  return user;
}

function numberField(form: FormData, name: string): number {
  const value = Number(form.get(name));
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${name}`);
  return value;
}

export async function signInAction(form: FormData) {
  const path = '/signin';
  // Owner-only access (RR-22): the token resolves server-side to the configured identity.
  // It never accepts an account id, a role or a name from the client.
  const ownerToken = form.get('ownerToken');
  if (typeof ownerToken === 'string' && ownerToken !== '') {
    let userId: number;
    try {
      userId = await ownerSignIn(ownerToken);
    } catch (error) {
      back(path, error instanceof Error ? error.message : 'Owner sign-in failed');
    }
    (await cookies()).set(SESSION_COOKIE, sessionValue(userId), { httpOnly: true, sameSite: 'lax', path: '/' });
    redirect('/');
  }
  const existing = form.get('existingUserId');
  let userId: number;
  if (typeof existing === 'string' && existing !== '') {
    const candidateId = Number(existing);
    if (!Number.isSafeInteger(candidateId) || candidateId <= 0) back(path, 'Unknown account');
    // Server-side check: only reviewer and recruiter accounts can be picked. The protected
    // owner moderator is never reachable through account selection or an id (RR-22).
    const found = await pool.query('SELECT role FROM users WHERE id = $1', [candidateId]);
    if (!found.rowCount || !['candidate', 'recruiter'].includes(String(found.rows[0].role))) back(path, 'Unknown account');
    userId = candidateId;
  } else {
    const displayName = String(form.get('displayName') ?? '');
    const role = String(form.get('role') ?? '') as DemoRole;
    if (role !== 'reviewer' && role !== 'recruiter') back(path, 'Public sign-up offers reviewer or recruiter only');
    try {
      userId = await registerDemoUser(displayName, role);
    } catch (error) {
      back(path, error instanceof Error ? error.message : 'Could not create the account');
    }
  }
  (await cookies()).set(SESSION_COOKIE, sessionValue(userId), { httpOnly: true, sameSite: 'lax', path: '/' });
  redirect('/');
}

export async function signOutAction() {
  (await cookies()).delete(SESSION_COOKIE);
  redirect('/');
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
    back(path, error instanceof Error ? error.message : 'Could not register the listing');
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
    back(path, error instanceof Error ? error.message : 'Could not decide the claim');
  }
  back(path);
}

function ratingFrom(form: FormData): Rating {
  const dimensions: Record<string, number> = {};
  for (const [key, value] of form.entries())
    if (key.startsWith('dimension_') && value !== '' && Number.isInteger(Number(value)))
      dimensions[key.slice('dimension_'.length)] = Number(value);
  return {
    rating: Number(form.get('rating')),
    dimensions,
    occurredAt: String(form.get('occurredAt') ?? '') || undefined,
    outcome: String(form.get('outcome') ?? '') || undefined,
    wouldRecommend: form.get('wouldRecommend') === null ? undefined : form.get('wouldRecommend') === 'yes',
  };
}

export async function submitReviewAction(form: FormData) {
  const kind = String(form.get('kind') ?? '');
  const key = String(form.get('key') ?? '');
  const path = `/submit?kind=${encodeURIComponent(kind)}&key=${encodeURIComponent(key)}`;
  const user = await requireUser(path, ['candidate']);
  try {
    if (kind === 'recruiter') await submit(storeActor(user), numberField(form, 'targetId'), ratingFrom(form));
    else if (kind === 'firm') await submitFirm(storeActor(user), numberField(form, 'targetId'), ratingFrom(form));
    else back(path, 'Pick a recruiter or firm');
  } catch (error) {
    back(path, error instanceof Error ? error.message : 'Could not submit the review');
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
    back(path, error instanceof Error ? error.message : 'Could not moderate the review');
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
    back(path, error instanceof Error ? error.message : 'Could not quarantine the contributor');
  }
  back(path);
}

export async function liftQuarantineAction(form: FormData) {
  const path = '/moderate';
  const user = await requireOwnerModerator(path);
  try {
    await liftQuarantine(storeActor(user), numberField(form, 'userId'));
  } catch (error) {
    back(path, error instanceof Error ? error.message : 'Could not lift the quarantine');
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
    back(path, error instanceof Error ? error.message : 'Could not import the file');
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
    back(path, error instanceof Error ? error.message : 'Could not approve the batch');
  }
  redirect(`${path}?batch=${batchId}`);
}