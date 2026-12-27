// RR-23: whether the global anonymous ceiling applies is a setting, not a code change.
// The setting lives in intake-limit-mode.ts, which imports nothing: instrumentation.ts
// reads it at boot from every runtime (Next also compiles that file for the Edge
// runtime, which cannot load this module's Node-only imports below). The names are
// re-exported here so intake consumers keep importing them from './intake'.
import { intakeLimitMode } from './intake-limit-mode';
export {
  INTAKE_LIMIT_MODES, INTAKE_LIMIT_MODE_ENV, InvalidIntakeLimitModeError, intakeLimitMode,
} from './intake-limit-mode';
export type { IntakeLimitMode } from './intake-limit-mode';
import pool from '../src/lib/db';
import { UserError } from '../src/lib/user-error';
import { transaction } from '../reviews/reviews';
import { senderBucket } from './peer';
import type { SessionUser } from './session';

// RR-9: private feedback, correction and takedown intake with an owner-only queue.
// The user contract: anyone, including anonymous visitors, can file a request and gets
// the same generic acknowledgement; the exact private content goes only to the sole
// owner moderator; abuse limits and a provisional retention window bound what is kept;
// deleting content leaves only minimal non-content audit facts. Nothing here is ever
// public: no public page, API, sitemap or aggregate reads these tables.

export const INTAKE_KINDS = ['feedback', 'correction', 'takedown'] as const;
export type IntakeKind = (typeof INTAKE_KINDS)[number];
export const MESSAGE_MAX = 2000;
export const CONTACT_MAX = 254;
// Provisional synthetic-demo policy, not an approved production or legal policy. The
// store applies it on every submission and every queue read; the demo records the
// choice here.
export const RETENTION_DAYS = 30;
export const INTAKE_LIMIT = 10;
export const INTAKE_WINDOW_HOURS = 24;
// RR-23: the global anonymous ceiling for the same 24-hour window, across all anonymous
// senders together. Per-sender buckets alone would leave intake unbounded against a
// sender who rotates peer addresses or burns fresh identities; this keeps the total
// work of processing anonymous intake bounded no matter what.
export const INTAKE_GLOBAL_LIMIT = 200;

// Strips control characters that add nothing and cannot be stored (Postgres text
// cannot hold NUL), then enforces the size ceiling by refusing, not truncating.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function textField(value: unknown, max: number, tooLong: string): string {
  if (typeof value !== 'string') throw new UserError('Invalid submission');
  const trimmed = value.replace(CONTROL_CHARS, '').trim();
  if (trimmed.length > max) throw new UserError(tooLong);
  return trimmed;
}

export type IntakeSubmission = {
  user: SessionUser | null;
  kind: unknown;
  reference: unknown;
  message: unknown;
  contact: unknown;
  // Normalized peer address string from the action layer (peer.ts), used only to key the
  // anonymous rate bucket. Signed-in submissions ignore it.
  peer?: unknown;
};

// RR-29 feedback preselect: a profile page can link straight to the form with
// ?reference=kind:key — the same packed format submitIntake validates. The raw
// param is matched against the real listing rows before it preselects anything,
// so a stale, malformed or forged reference falls back to the whole-site default
// instead of selecting a row that does not exist. Pure so tests pin the format.
export function matchListingReference<T extends { kind: string; key: string }>(rows: readonly T[], raw: unknown): T | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const separator = trimmed.indexOf(':');
  if (separator <= 0) return null;
  const kind = trimmed.slice(0, separator);
  const key = trimmed.slice(separator + 1);
  if ((kind !== 'recruiter' && kind !== 'firm') || !key) return null;
  return rows.find(row => row.kind === kind && row.key === key) ?? null;
}

// Accepted intake stores only what the form asked for: the kind, at most one listing
// reference, the message, an optional contact and, for signed-in users, the server-side
// identity. Returns nothing the caller could use as a receipt or public reference.
export async function submitIntake({ user, kind, reference, message, contact, peer }: IntakeSubmission): Promise<void> {
  if (typeof kind !== 'string' || !(INTAKE_KINDS as readonly string[]).includes(kind)) {
    throw new UserError('Pick a valid request type');
  }
  const normalizedKind = kind as IntakeKind;
  const normalizedMessage = textField(message, MESSAGE_MAX, `The message is too long (${MESSAGE_MAX} characters at most)`);
  if (!normalizedMessage) throw new UserError('A message is required');
  const normalizedContact =
    textField(contact, CONTACT_MAX, `That contact detail is too long (${CONTACT_MAX} characters at most)`) || null;

  const rawReference = typeof reference === 'string' ? reference.trim() : '';
  let targetKind: 'recruiter' | 'firm' | null = null;
  let targetKey = '';
  if (rawReference) {
    const [packedKind, ...rest] = rawReference.split(':');
    targetKey = rest.join(':');
    if ((packedKind === 'recruiter' || packedKind === 'firm') && targetKey) {
      // Firm ids are numeric and in range; refuse anything else here so a malformed
      // reference can never surface a raw Postgres error, the same way reviews/bulk.ts
      // validates its rows.
      if (packedKind === 'firm' &&
        (!/^\d+$/.test(targetKey) || !Number.isSafeInteger(Number(targetKey)) || Number(targetKey) <= 0)) {
        throw new UserError('Invalid listing reference');
      }
      targetKind = packedKind;
    } else throw new UserError('Invalid listing reference');
  } else if (normalizedKind !== 'feedback') {
    throw new UserError(`A ${normalizedKind} needs a recruiter or firm to point at`);
  }

  // The public form promises deletion after the retention window, so honor the cutoff on
  // every submission too; stale text must not survive just because no owner read the queue.
  await applyRetentionCutoff();

  // Nothing in-band is trustworthy identity: a signed-in user gets a personal bucket, and
  // an anonymous sender gets a per-sender bucket keyed by a salted hash of the peer
  // address (RR-23), so one abusive sender can no longer exhaust the intake for every
  // other visitor. A global anonymous cap bounds intake against rotating senders —
  // but only while the limit mode says so (see intakeLimitMode).
  // RR-33: only a Clerk-verified account keeps a personal bucket outside the ceiling.
  // A demo account costs nothing to mint, so it gets its own 'demo:' bucket that the
  // global ceiling counts together with anonymous senders.
  const clerkVerified = !!user?.clerkUserId;
  const bucket = !user ? senderBucket(typeof peer === 'string' ? peer : '')
    : clerkVerified ? `user:${user.userId}` : `demo:${user.userId}`;
  const globalCeiling = !clerkVerified && intakeLimitMode() === 'pre-launch';

  await transaction(async client => {
    // Serialize the count-then-insert. Under READ COMMITTED, concurrent submissions
    // would each read the same sub-limit count and blow past the cap. Anonymous
    // submissions take the global lock first and then the sender lock, in one fixed
    // order, so concurrent submissions can never deadlock. Demo-account submissions
    // (no Clerk identity, RR-33) take the same two locks in the same order;
    // Clerk-verified submissions touch only their own bucket lock, and in launch mode the global ceiling is off so its
    // lock is not taken at all — a transaction that never waits on the global lock
    // cannot be part of a wait cycle with one that does.
    if (globalCeiling) await client.query("SELECT pg_advisory_xact_lock(hashtext('rr20-intake-global'))");
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [bucket]);
    let recruiterId: number | null = null;
    let companyId: number | null = null;
    if (targetKind === 'recruiter') {
      const found = await client.query('SELECT id FROM recruiters WHERE public_slug = $1', [targetKey]);
      if (!found.rowCount) throw new UserError('That listing does not exist');
      recruiterId = Number(found.rows[0].id);
    } else if (targetKind === 'firm') {
      const found = await client.query('SELECT id FROM companies WHERE id = $1', [Number(targetKey)]);
      if (!found.rowCount) throw new UserError('That listing does not exist');
      companyId = Number(found.rows[0].id);
    }
    const rate = await client.query(
      `SELECT count(*)::int AS count FROM rr9_intake_events
       WHERE bucket = $1 AND created_at > clock_timestamp() - ($2 || ' hours')::interval`,
      [bucket, INTAKE_WINDOW_HOURS]
    );
    if (rate.rows[0].count >= INTAKE_LIMIT) throw new UserError('Too many requests right now; try again later');
    // The same generic refusal for the global ceiling: which limit tripped is not the
    // sender's business, and signed-in submissions never reach this check. In launch
    // mode the check is gone entirely — per-sender buckets are the only anonymous cap.
    if (globalCeiling) {
      const global = await client.query(
        `SELECT count(*)::int AS count FROM rr9_intake_events
         WHERE (bucket LIKE 'anon:%' OR bucket LIKE 'demo:%') AND created_at > clock_timestamp() - ($1 || ' hours')::interval`,
        [INTAKE_WINDOW_HOURS]
      );
      if (global.rows[0].count >= INTAKE_GLOBAL_LIMIT) throw new UserError('Too many requests right now; try again later');
    }

    const inserted = await client.query(
      `INSERT INTO rr9_private_requests
         (kind, target_recruiter_id, target_company_id, message, contact, submitted_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [normalizedKind, recruiterId, companyId, normalizedMessage, normalizedContact, user?.userId ?? null]
    );
    await client.query(`INSERT INTO rr9_request_events (request_id, action, acted_by) VALUES ($1, 'received', $2)`, [
      inserted.rows[0].id,
      user?.userId ?? null
    ]);
    await client.query('INSERT INTO rr9_intake_events (bucket) VALUES ($1)', [bucket]);
    await client.query(`DELETE FROM rr9_intake_events WHERE created_at < clock_timestamp() - interval '1 day'`);
  });
}

export type IntakeRequestRow = {
  id: number;
  kind: IntakeKind;
  status: 'pending' | 'resolved' | 'rejected';
  targetKind: 'recruiter' | 'firm' | 'site';
  targetName: string;
  targetKey: string;
  message: string | null;
  contact: string | null;
  submitterName: string;
  submittedAt: Date;
  resolvedAt: Date | null;
  purgedAt: Date | null;
  purgeReason: 'owner_delete' | 'retention_cutoff' | null;
};

const REQUEST_SELECT = `
  SELECT r.id::int, r.kind, r.status, r.message, r.contact, r.submitted_at, r.resolved_at,
         r.purged_at, r.purge_reason,
         CASE WHEN r.target_recruiter_id IS NOT NULL THEN 'recruiter'
              WHEN r.target_company_id IS NOT NULL THEN 'firm'
              ELSE 'site' END AS target_kind,
         COALESCE(rec.name, c.name, 'The whole site') AS target_name,
         COALESCE(rec.public_slug, r.target_company_id::text) AS target_key,
         COALESCE(p.display_name, 'user ' || r.submitted_by::text, 'Anonymous') AS submitter_name
  FROM rr9_private_requests r
  LEFT JOIN recruiters rec ON rec.id = r.target_recruiter_id
  LEFT JOIN companies c ON c.id = r.target_company_id
  LEFT JOIN rr20_demo_profiles p ON p.user_id = r.submitted_by`;

// The queue read applies the provisional retention cutoff first, so stale private text
// is deleted by the mere act of an owner opening the queue. Callers that also read
// counts or events must await this before those reads.
export async function ownerIntakeQueue(): Promise<IntakeRequestRow[]> {
  await applyRetentionCutoff();
  const result = await pool.query(`${REQUEST_SELECT} ORDER BY r.submitted_at DESC, r.id DESC LIMIT 200`);
  return result.rows.map((row: Record<string, unknown>) => ({
    id: Number(row.id),
    kind: row.kind as IntakeRequestRow['kind'],
    status: row.status as IntakeRequestRow['status'],
    targetKind: row.target_kind as IntakeRequestRow['targetKind'],
    targetName: String(row.target_name),
    targetKey: row.target_key === null ? '' : String(row.target_key),
    message: row.message === null ? null : String(row.message),
    contact: row.contact === null ? null : String(row.contact),
    submitterName: String(row.submitter_name),
    submittedAt: new Date(String(row.submitted_at)),
    resolvedAt: row.resolved_at ? new Date(String(row.resolved_at)) : null,
    purgedAt: row.purged_at ? new Date(String(row.purged_at)) : null,
    purgeReason: row.purge_reason as IntakeRequestRow['purgeReason'],
  }));
}

export async function intakeCounts(): Promise<{ pending: number; decided: number; purged: number; total: number }> {
  const result = await pool.query(`
    SELECT count(*) FILTER (WHERE status = 'pending' AND purged_at IS NULL)::int AS pending,
           count(*) FILTER (WHERE status <> 'pending' AND purged_at IS NULL)::int AS decided,
           count(*) FILTER (WHERE purged_at IS NOT NULL)::int AS purged,
           count(*)::int AS total
    FROM rr9_private_requests`);
  return result.rows[0];
}

export type IntakeEventRow = {
  id: number;
  requestId: number;
  action: 'received' | 'resolved' | 'rejected' | 'purged';
  actorName: string;
  actedAt: Date;
};

// The audit trail for the owner queue. It records actions and actors only; private text
// was never written to it in the first place.
export async function intakeEvents(limit = 100): Promise<IntakeEventRow[]> {
  const result = await pool.query(
    `SELECT e.id::int, e.request_id::int, e.action, e.acted_at,
            COALESCE(p.display_name, 'user ' || e.acted_by::text,
                     CASE WHEN e.action = 'received' THEN 'Anonymous' ELSE 'System' END) AS actor_name
     FROM rr9_request_events e
     LEFT JOIN rr20_demo_profiles p ON p.user_id = e.acted_by
     ORDER BY e.id DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map((row: Record<string, unknown>) => ({
    id: Number(row.id),
    requestId: Number(row.request_id),
    action: row.action as IntakeEventRow['action'],
    actorName: String(row.actor_name),
    actedAt: new Date(String(row.acted_at)),
  }));
}

// Owner-only decisions. The action layer enforces the owner check; the store checks the
// moderator role again as an inner defense, the same way the rr8 moderation store does.
export async function decideIntake(
  owner: SessionUser,
  requestId: number,
  decision: 'resolve' | 'reject'
): Promise<void> {
  if (owner.role !== 'moderator') throw new UserError('Forbidden');
  const action = decision === 'resolve' ? 'resolved' : 'rejected';
  await transaction(async client => {
    const decided = await client.query(
      `UPDATE rr9_private_requests
       SET status = $2, resolved_at = clock_timestamp(), resolved_by = $3
       WHERE id = $1 AND status = 'pending' AND purged_at IS NULL
       RETURNING id`,
      [requestId, action, owner.userId]
    );
    if (!decided.rowCount) throw new UserError('Not found or already decided');
    await client.query(`INSERT INTO rr9_request_events (request_id, action, acted_by) VALUES ($1, $2, $3)`, [
      requestId,
      action,
      owner.userId
    ]);
  });
}

// Owner-only content deletion. Private text goes away; the tombstone facts (kind,
// target, who submitted, when) stay for the audit trail. The database CHECK constraint
// refuses any purge that would leave text behind.
export async function purgeIntake(owner: SessionUser, requestId: number): Promise<void> {
  if (owner.role !== 'moderator') throw new UserError('Forbidden');
  await transaction(async client => {
    const purged = await client.query(
      `UPDATE rr9_private_requests
       SET message = NULL, contact = NULL, purged_at = clock_timestamp(),
           purged_by = $2, purge_reason = 'owner_delete'
       WHERE id = $1 AND purged_at IS NULL
       RETURNING id`,
      [requestId, owner.userId]
    );
    if (!purged.rowCount) throw new UserError('Not found or already purged');
    await client.query(`INSERT INTO rr9_request_events (request_id, action, acted_by) VALUES ($1, 'purged', $2)`, [
      requestId,
      owner.userId
    ]);
  });
}

// Provisional retention cutoff: private text older than the window is deleted, keeping
// only the non-content facts. Exported for tests and applied by ownerIntakeQueue.
export async function applyRetentionCutoff(): Promise<number> {
  return transaction(async client => {
    const stale = await client.query(
      `UPDATE rr9_private_requests
       SET message = NULL, contact = NULL, purged_at = clock_timestamp(), purge_reason = 'retention_cutoff'
       WHERE purged_at IS NULL AND submitted_at < clock_timestamp() - make_interval(days => $1)
       RETURNING id`,
      [RETENTION_DAYS]
    );
    for (const row of stale.rows) {
      await client.query(`INSERT INTO rr9_request_events (request_id, action) VALUES ($1, 'purged')`, [row.id]);
    }
    return stale.rowCount ?? 0;
  });
}
