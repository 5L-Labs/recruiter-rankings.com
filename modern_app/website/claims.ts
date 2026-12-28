import { randomBytes } from 'node:crypto';
import pool from '../src/lib/db';
import { UserError } from '../src/lib/user-error';
import type { PoolClient } from 'pg';
import { quarantined, transaction } from '../reviews/reviews';
import type { SessionUser } from './session';

// RR-7: sign-in alone is never proof of ownership. A recruiter-role account registers a
// listing, which stays unverified until a moderator approves the pending claim; every step
// is audit-logged in rr8_audit_actions.
export const REGIONS = ['US', 'EU', 'APAC', 'Remote'] as const;
const LINKEDIN = /^https:\/\/(www\.)?linkedin\.com\/in\/[\w-]+\/?$/;

function audit(client: PoolClient, action: string, actorId: number, claimId: number, notes: Record<string, unknown>) {
  return client.query(`INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
    VALUES ($1, $2, 'ProfileClaim', $3, $4)`, [action, actorId, claimId, JSON.stringify(notes)]);
}

export type Registration = { user: SessionUser; name: string; region: string; firmId?: number; firmName?: string; linkedinUrl?: string };

export const CLAIM_LIMIT = 3;
export const CLAIM_WINDOW_HOURS = 24;

export async function registerRecruiterListing({ user, name, region, firmId, firmName, linkedinUrl }: Registration) {
  if (user.role !== 'recruiter') throw new UserError('Forbidden');
  const trimmedName = name.trim().slice(0, 60);
  if (trimmedName.length < 2) throw new UserError('A listing name is required');
  if (!(REGIONS as readonly string[]).includes(region)) throw new UserError('Pick a region');
  const url = linkedinUrl?.trim() || undefined;
  if (url && !LINKEDIN.test(url)) throw new UserError('The LinkedIn profile URL looks invalid');
  return transaction(async client => {
    // RR-36: a quarantined account files nothing new, and listing creation is capped
    // per user. The per-user advisory lock serializes count-then-insert, as intake does.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`claim:${user.userId}`]);
    if (await quarantined(client, user.userId)) throw new UserError('Quarantined');
    const recent = await client.query(
      `SELECT count(*)::int AS count FROM profile_claims
       WHERE user_id = $1 AND created_at > now() - ($2 || ' hours')::interval`, [user.userId, CLAIM_WINDOW_HOURS]);
    if (recent.rows[0].count >= CLAIM_LIMIT) throw new UserError('Too many new listings right now; try again later');
    let companyId = firmId ?? null;
    if (companyId === null && firmName?.trim()) {
      const firm = firmName.trim().slice(0, 60);
      const existing = await client.query('SELECT id FROM companies WHERE lower(name) = lower($1)', [firm]);
      companyId = existing.rowCount ? Number(existing.rows[0].id) : null;
      if (companyId === null) {
        const created = await client.query('INSERT INTO companies (name, created_at, updated_at) VALUES ($1, now(), now()) RETURNING id', [firm]);
        companyId = Number(created.rows[0].id);
      }
    } else if (companyId !== null) {
      const exists = await client.query('SELECT id FROM companies WHERE id = $1', [companyId]);
      if (!exists.rowCount) throw new UserError('Unknown firm');
    }
    // 8-hex public slug, like the legacy seed; retry on a collision.
    let slug = '';
    let recruiterRow;
    for (let attempt = 0; attempt < 5; attempt++) {
      slug = randomBytes(4).toString('hex');
      const inserted = await client.query(`INSERT INTO recruiters (name, public_slug, company_id, region, linkedin_url, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, now(), now()) ON CONFLICT (public_slug) DO NOTHING RETURNING id`,
        [trimmedName, slug, companyId, region, url ?? null]);
      if (inserted.rowCount) { recruiterRow = inserted.rows[0]; break; }
    }
    if (!recruiterRow) throw new UserError('Slug collision; try again');
    const recruiterId = Number(recruiterRow.id);
    // The claim records how identity was established at registration (RR-15
    // follow-up): a real Clerk sign-in backs the claim with a linked identity
    // provider (LinkedIn — the RR-7 registration invariant: the LinkedIn URL and
    // the sign-in identity travel together), so it can later badge as
    // LinkedIn-verified. The demo sign-in path sets no clerk id, so its claims
    // carry NULL and rest on the moderator's judgment alone. Sign-in still never
    // proves ownership by itself — the moderator approval does.
    const claim = await client.query(`INSERT INTO profile_claims (user_id, recruiter_id, verification_method, identity_provider, created_at, updated_at)
      VALUES ($1, $2, 'li', $3, now(), now()) RETURNING id`, [user.userId, recruiterId, user.clerkUserId ? 'linkedin' : null]);
    const claimId = Number(claim.rows[0].id);
    await audit(client, 'claim_submitted', user.userId, claimId, { recruiterId, name: trimmedName, slug });
    return { slug, recruiterId, claimId };
  });
}

export async function decideClaim(user: SessionUser, claimId: number, decision: 'approve' | 'reject') {
  if (user.role !== 'moderator') throw new UserError('Forbidden');
  if (decision !== 'approve' && decision !== 'reject') throw new UserError('Invalid decision');
  return transaction(async client => {
    const decided = decision === 'approve'
      ? await client.query(`UPDATE profile_claims SET verified_at = now(), updated_at = now()
          WHERE id = $1 AND verified_at IS NULL AND revoked_at IS NULL RETURNING recruiter_id::int`, [claimId])
      : await client.query(`UPDATE profile_claims SET revoked_at = now(), updated_at = now()
          WHERE id = $1 AND verified_at IS NULL AND revoked_at IS NULL RETURNING recruiter_id::int`, [claimId]);
    if (!decided.rowCount) throw new UserError('Not found or already decided');
    const recruiterId = decided.rows[0].recruiter_id;
    if (decision === 'approve')
      await client.query('UPDATE recruiters SET verified_at = now(), updated_at = now() WHERE id = $1', [recruiterId]);
    await audit(client, decision === 'approve' ? 'claim_approved' : 'claim_rejected', user.userId, claimId, { recruiterId });
    return { recruiterId };
  });
}

export type ClaimRow = { claimId: number; recruiterId: number; recruiterName: string; slug: string; claimantName: string;
  // The identity provider behind the claim, if any (RR-15 follow-up): 'linkedin'
  // when registration went through a real Clerk sign-in, null on the demo path.
  identityProvider: string | null;
  submittedAt: Date };
// Pending ownership claims awaiting a moderator decision.
export async function pendingClaims(): Promise<ClaimRow[]> {
  const result = await pool.query(`SELECT c.id::int AS claim_id, c.recruiter_id::int AS recruiter_id, r.name AS recruiter_name,
    r.public_slug AS slug, c.created_at AS submitted_at, c.identity_provider, COALESCE(p.display_name, 'user ' || c.user_id::text) AS claimant_name
    FROM profile_claims c
    JOIN recruiters r ON r.id = c.recruiter_id
    LEFT JOIN rr20_demo_profiles p ON p.user_id = c.user_id
    WHERE c.verified_at IS NULL AND c.revoked_at IS NULL ORDER BY c.id LIMIT 100`);
  return result.rows.map((row: Record<string, unknown>) => ({
    claimId: Number(row.claim_id),
    recruiterId: Number(row.recruiter_id),
    recruiterName: String(row.recruiter_name),
    slug: String(row.slug),
    claimantName: String(row.claimant_name),
    identityProvider: row.identity_provider ? String(row.identity_provider) : null,
    submittedAt: row.submitted_at as Date,
  }));
}
