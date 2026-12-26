import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool, resetDb } from '../src/test/db';
import { registerRecruiterListing, decideClaim, pendingClaims, REGIONS } from './claims';
import { publicRecruiterProfile, directoryEntries } from './listings';
import type { SessionUser } from './session';

let user: (id: number, role: string) => SessionUser;
let recruiterRole: SessionUser;
let moderator: SessionUser;

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS rr20_demo_owner_moderator, rr20_demo_profiles, rr8_submissions, rr8_moderation_decisions, rr8_metrics, rr8_reviews, rr8_slots, rr8_audit_actions, rr8_quarantines, rr8_import_batches, rr8_replies, rr8_reply_decisions, rr8_reply_tokens CASCADE');
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  user = (id: number, role: string) => ({ userId: id, role, displayName: `user ${id}` });
  const rows = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at) VALUES
    ('rr20-claims-recruiter', 'recruiter', now(), now()),
    ('rr20-claims-moderator', 'moderator', now(), now()),
    ('rr20-claims-reviewer', 'candidate', now(), now()) RETURNING id, role`);
  const byRole = Object.fromEntries(rows.rows.map(row => [row.role, Number(row.id)]));
  recruiterRole = user(byRole.recruiter, 'recruiter');
  moderator = user(byRole.moderator, 'moderator');
});
afterAll(() => pool.end());

const registration = (overrides: Partial<Parameters<typeof registerRecruiterListing>[0]> = {}) => ({
  user: recruiterRole, name: 'Alex Rivera', region: 'US', linkedinUrl: 'https://www.linkedin.com/in/alex-rivera-demo/', ...overrides,
});

describe('RR-7 recruiter registration', () => {
  it('is for recruiter accounts only', async () => {
    const reviewer = user(3, 'candidate');
    await expect(registerRecruiterListing(registration({ user: reviewer }))).rejects.toThrow('Forbidden');
    await expect(registerRecruiterListing(registration({ user: moderator }))).rejects.toThrow('Forbidden');
    expect((await pool.query('SELECT count(*)::int AS count FROM recruiters')).rows[0].count).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS count FROM profile_claims')).rows[0].count).toBe(0);
  });

  it('validates the name, region and LinkedIn URL, and demands one firm choice', async () => {
    await expect(registerRecruiterListing(registration({ name: '  A  ' }))).rejects.toThrow('name');
    await expect(registerRecruiterListing(registration({ region: 'Mars' }))).rejects.toThrow('region');
    await expect(registerRecruiterListing(registration({ linkedinUrl: 'https://example.com/in/alex' }))).rejects.toThrow('LinkedIn');
    await expect(registerRecruiterListing(registration({ firmId: 999 }))).rejects.toThrow('Unknown firm');
    expect((await pool.query('SELECT count(*)::int AS count FROM recruiters')).rows[0].count).toBe(0);
  });

  it('creates an unverified listing plus a pending ownership claim, both audit-logged', async () => {
    const { slug, claimId, recruiterId } = await registerRecruiterListing(registration());
    expect(slug).toMatch(/^[0-9a-f]{8}$/);
    const recruiter = (await pool.query('SELECT name, region, verified_at, linkedin_url FROM recruiters WHERE id = $1', [recruiterId])).rows[0];
    expect(recruiter).toMatchObject({ name: 'Alex Rivera', region: 'US', verified_at: null });
    const claim = (await pool.query('SELECT user_id::int AS user_id, verification_method, identity_provider, verified_at, revoked_at FROM profile_claims WHERE id = $1', [claimId])).rows[0];
    // The demo sign-in path carries no identity provider (only a real Clerk session
    // sets a clerk id), so the claim rests on the moderator's judgment alone.
    expect(claim).toMatchObject({ user_id: recruiterRole.userId, verification_method: 'li', identity_provider: null, verified_at: null, revoked_at: null });
    const audit = (await pool.query('SELECT action, actor_id::int AS actor_id, subject_type, subject_id::int AS subject_id FROM rr8_audit_actions ORDER BY id')).rows[0];
    expect(audit).toEqual({ action: 'claim_submitted', actor_id: recruiterRole.userId, subject_type: 'ProfileClaim', subject_id: claimId });
    const queue = await pendingClaims();
    expect(queue).toEqual([{ claimId, recruiterId, recruiterName: 'Alex Rivera', slug, claimantName: 'user ' + recruiterRole.userId, identityProvider: null, submittedAt: expect.any(Date) }]);
  });

  it('records the identity provider when registration went through a real Clerk sign-in', async () => {
    // A Clerk-authenticated session carries the provider id; the moderator sees
    // "VERIFIED OWNER" evidence instead of "Moderator Approved (No IDP)".
    const signedIn = { ...recruiterRole, clerkUserId: 'user_demoClerk' } as SessionUser;
    const { claimId } = await registerRecruiterListing(registration({ user: signedIn }));
    const claim = (await pool.query('SELECT identity_provider FROM profile_claims WHERE id = $1', [claimId])).rows[0];
    expect(claim.identity_provider).toBe('linkedin');
    const queue = await pendingClaims();
    expect(queue).toEqual([{ claimId, recruiterId: expect.any(Number), recruiterName: 'Alex Rivera', slug: expect.stringMatching(/^[0-9a-f]{8}$/), claimantName: 'user ' + recruiterRole.userId, identityProvider: 'linkedin', submittedAt: expect.any(Date) }]);
  });

  it('reuses an existing firm case-insensitively, or creates the firm, and accepts all regions', async () => {
    const { rows } = await pool.query("INSERT INTO companies (name, created_at, updated_at) VALUES ('Northwind Talent', now(), now()) RETURNING id::int AS id");
    const firmId = rows[0].id;
    const first = await registerRecruiterListing(registration({ firmName: 'northwind talent' }));
    expect((await pool.query('SELECT count(*)::int AS count FROM companies')).rows[0].count).toBe(1);
    expect((await pool.query('SELECT company_id::int AS company_id FROM recruiters WHERE id = $1', [first.recruiterId])).rows[0].company_id).toBe(firmId);
    await registerRecruiterListing(registration({ firmId, region: 'APAC', name: 'Sam Second' }));
    expect((await pool.query('SELECT count(*)::int AS count FROM companies')).rows[0].count).toBe(1);
    for (const region of REGIONS) await registerRecruiterListing(registration({ region, name: `R ${region}` }));
  });
});

describe('RR-7 ownership approval', () => {
  it('is for moderators only, and one decision is final', async () => {
    const { claimId } = await registerRecruiterListing(registration());
    const reviewer = user(3, 'candidate');
    await expect(decideClaim(reviewer, claimId, 'approve')).rejects.toThrow('Forbidden');
    await expect(decideClaim(moderator, claimId, 'flip' as never)).rejects.toThrow('Invalid decision');
    await expect(decideClaim(moderator, 999, 'approve')).rejects.toThrow('Not found');
    await expect(decideClaim(moderator, claimId, 'reject'));
    await expect(decideClaim(moderator, claimId, 'approve')).rejects.toThrow('already decided');
    const recruiter = (await pool.query('SELECT r.verified_at FROM recruiters r JOIN profile_claims c ON c.recruiter_id = r.id WHERE c.id = $1', [claimId])).rows[0];
    expect(recruiter.verified_at).toBeNull();
    const audit = (await pool.query('SELECT action FROM rr8_audit_actions ORDER BY id')).rows.map(row => row.action);
    expect(audit).toEqual(['claim_submitted', 'claim_rejected']);
    expect(await pendingClaims()).toEqual([]);
  });

  it('approve marks the listing verified and clears the queue', async () => {
    const { claimId, recruiterId } = await registerRecruiterListing(registration());
    await decideClaim(moderator, claimId, 'approve');
    const recruiter = (await pool.query('SELECT verified_at IS NOT NULL AS verified FROM recruiters WHERE id = $1', [recruiterId])).rows[0];
    expect(recruiter.verified).toBe(true);
    const claim = (await pool.query('SELECT verified_at IS NOT NULL AS verified, revoked_at FROM profile_claims WHERE id = $1', [claimId])).rows[0];
    expect(claim).toEqual({ verified: true, revoked_at: null });
    const audit = (await pool.query('SELECT action, notes FROM rr8_audit_actions ORDER BY id')).rows.map(row => row.action);
    expect(audit).toEqual(['claim_submitted', 'claim_approved']);
    expect(await pendingClaims()).toEqual([]);
  });

  it('badges the real registration path: null while pending, moderator once approved, null after a revocation', async () => {
    // The full lifecycle through the real store calls (audit finding): approve
    // sets both the claim's verified_at and the legacy recruiters.verified_at
    // marker, so a later revocation of the claim must not fall back to that
    // marker — a revoked claim may not carry a stronger badge than the approved
    // one had. The app has no revoke action; revocation is what a moderator
    // does at the database, so the test does the same.
    const { slug, claimId } = await registerRecruiterListing(registration());
    expect((await publicRecruiterProfile(slug))?.meta).toMatchObject({ verified: false, verification: null });
    await decideClaim(moderator, claimId, 'approve');
    expect((await publicRecruiterProfile(slug))?.meta).toMatchObject({ verified: true, verification: 'moderator' });
    await pool.query('UPDATE profile_claims SET revoked_at = now() WHERE id = $1', [claimId]);
    expect((await publicRecruiterProfile(slug))?.meta).toMatchObject({ verified: false, verification: null });
  });

  it('a legacy verified_at marker cannot verify a listing once any claim exists', async () => {
    // The RR-33 audit fix: the verified flag now derives from the same active
    // evidence as the badge, not from the recruiters.verified_at marker. A
    // recruiter imported with the legacy LinkedIn marker whose ownership claim
    // is then rejected stays unverified everywhere — the marker is no longer
    // independent evidence once the claims system has seen the listing, so
    // the JSON flag and the directory flag read false, matching the absent
    // badge. Without the fix both read true off the stale marker.
    const { slug, claimId } = await registerRecruiterListing(registration());
    await pool.query('UPDATE recruiters SET verified_at = now() WHERE public_slug = $1', [slug]);
    expect((await publicRecruiterProfile(slug))?.meta).toMatchObject({ verified: false, verification: null });
    expect((await directoryEntries()).entries.find(entry => entry.key === slug)).toMatchObject({ verified: false });
    await decideClaim(moderator, claimId, 'reject');
    expect((await publicRecruiterProfile(slug))?.meta).toMatchObject({ verified: false, verification: null });
    expect((await directoryEntries()).entries.find(entry => entry.key === slug)).toMatchObject({ verified: false });
  });
});
