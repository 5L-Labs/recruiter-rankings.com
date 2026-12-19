import pool from '../src/lib/db';

// Moderator dashboard reads. Moderators see contributor display names and structured
// review content — this is the moderation surface, never public. All writes go through
// the rr8 store (moderate/quarantine/bulk), which enforces roles and audit logging.

export type DashboardCounts = { pendingReviews: number; submissions24h: number; claimsBacklog: number; activeQuarantines: number; hiddenReplies: number };
export async function dashboardCounts(): Promise<DashboardCounts> {
  const { rows } = await pool.query(`SELECT
    (SELECT count(*)::int FROM rr8_reviews WHERE status = 'pending') AS pending_reviews,
    (SELECT count(*)::int FROM rr8_submissions WHERE submitted_at > clock_timestamp() - interval '24 hours') AS submissions_24h,
    (SELECT count(*)::int FROM profile_claims WHERE verified_at IS NULL AND revoked_at IS NULL) AS claims_backlog,
    (SELECT count(*)::int FROM rr8_quarantines WHERE lifted_at IS NULL) AS active_quarantines,
    (SELECT count(*)::int FROM rr8_replies WHERE status = 'hidden') AS hidden_replies`);
  const row = rows[0] as Record<string, number>;
  return { pendingReviews: row.pending_reviews, submissions24h: row.submissions_24h, claimsBacklog: row.claims_backlog, activeQuarantines: row.active_quarantines, hiddenReplies: row.hidden_replies };
}

export type PendingReview = {
  id: number; contributorName: string; targetKind: 'recruiter' | 'firm'; targetName: string; targetKey: string;
  rating: number; occurredAt: string | null; outcome: string | null; wouldRecommend: boolean | null;
  dimensions: Record<string, number>; importBatchId: number | null;
};
export async function pendingReviews(limit = 100): Promise<PendingReview[]> {
  const { rows } = await pool.query(`SELECT r.id::int, r.rating::float AS rating, to_char(r.occurred_at, 'YYYY-MM-DD') AS occurred_at, r.outcome, r.would_recommend,
      r.import_batch_id::int AS import_batch_id,
      (SELECT json_object_agg(dimension, score) FROM rr8_metrics m WHERE m.review_id = r.id) AS dimensions,
      COALESCE(p.display_name, 'user ' || s.contributor_id::text) AS contributor_name,
      CASE WHEN s.recruiter_id IS NOT NULL THEN 'recruiter' ELSE 'firm' END AS target_kind,
      COALESCE(rec.name, c.name) AS target_name, COALESCE(rec.public_slug, s.company_id::text) AS target_key
    FROM rr8_reviews r
    JOIN rr8_slots s ON s.id = r.slot_id
    LEFT JOIN rr20_demo_profiles p ON p.user_id = s.contributor_id
    LEFT JOIN recruiters rec ON rec.id = s.recruiter_id
    LEFT JOIN companies c ON c.id = s.company_id
    WHERE r.status = 'pending' ORDER BY r.id LIMIT $1`, [limit]);
  return rows.map((row: Record<string, unknown>) => ({
    id: Number(row.id),
    contributorName: String(row.contributor_name),
    targetKind: row.target_kind as PendingReview['targetKind'],
    targetName: String(row.target_name),
    targetKey: String(row.target_key),
    rating: Number(row.rating),
    occurredAt: row.occurred_at ? String(row.occurred_at) : null,
    outcome: row.outcome ? String(row.outcome) : null,
    wouldRecommend: row.would_recommend === null ? null : Boolean(row.would_recommend),
    dimensions: (row.dimensions ?? {}) as Record<string, number>,
    importBatchId: row.import_batch_id === null ? null : Number(row.import_batch_id),
  }));
}

// Published reviews for the moderation dashboard: the rows a Remove pulls back out of
// public aggregates (RR-19 moderation). Same shape as the pending queue.
export async function publishedReviews(limit = 25): Promise<PendingReview[]> {
  const { rows } = await pool.query(`SELECT r.id::int, r.rating::float AS rating, to_char(r.occurred_at, 'YYYY-MM-DD') AS occurred_at, r.outcome, r.would_recommend,
      r.import_batch_id::int AS import_batch_id,
      (SELECT json_object_agg(dimension, score) FROM rr8_metrics m WHERE m.review_id = r.id) AS dimensions,
      COALESCE(p.display_name, 'user ' || s.contributor_id::text) AS contributor_name,
      CASE WHEN s.recruiter_id IS NOT NULL THEN 'recruiter' ELSE 'firm' END AS target_kind,
      COALESCE(rec.name, c.name) AS target_name, COALESCE(rec.public_slug, s.company_id::text) AS target_key
    FROM rr8_reviews r
    JOIN rr8_slots s ON s.id = r.slot_id
    LEFT JOIN rr20_demo_profiles p ON p.user_id = s.contributor_id
    LEFT JOIN recruiters rec ON rec.id = s.recruiter_id
    LEFT JOIN companies c ON c.id = s.company_id
    WHERE r.status = 'approved' ORDER BY r.id DESC LIMIT $1`, [limit]);
  return rows.map((row: Record<string, unknown>) => ({
    id: Number(row.id),
    contributorName: String(row.contributor_name),
    targetKind: row.target_kind as PendingReview['targetKind'],
    targetName: String(row.target_name),
    targetKey: String(row.target_key),
    rating: Number(row.rating),
    occurredAt: row.occurred_at ? String(row.occurred_at) : null,
    outcome: row.outcome ? String(row.outcome) : null,
    wouldRecommend: row.would_recommend === null ? null : Boolean(row.would_recommend),
    dimensions: (row.dimensions ?? {}) as Record<string, number>,
    importBatchId: row.import_batch_id === null ? null : Number(row.import_batch_id),
  }));
}

export type ContributorRow = { userId: number; displayName: string; role: string; reviewCount: number; quarantined: boolean; quarantinedAt: Date | null; reason: string | null };

export async function contributorsOverview(): Promise<ContributorRow[]> {
  const { rows } = await pool.query(`SELECT u.id::int, COALESCE(p.display_name, 'user ' || u.id::text) AS display_name, u.role,
      (SELECT count(*)::int FROM rr8_reviews r JOIN rr8_slots s ON s.id = r.slot_id AND s.contributor_id = u.id) AS review_count,
      (q.user_id IS NOT NULL) AS quarantined, q.quarantined_at, q.reason
    FROM users u
    LEFT JOIN rr20_demo_profiles p ON p.user_id = u.id
    LEFT JOIN rr8_quarantines q ON q.user_id = u.id AND q.lifted_at IS NULL
    ORDER BY review_count DESC, u.id LIMIT 100`);
  return rows.map((row: Record<string, unknown>) => ({
    userId: Number(row.id), displayName: String(row.display_name), role: String(row.role),
    reviewCount: Number(row.review_count), quarantined: Boolean(row.quarantined),
    quarantinedAt: (row.quarantined_at as Date | null) ?? null, reason: row.reason ? String(row.reason) : null,
  }));
}

export type AuditEntry = { id: number; action: string; actorName: string; subjectType: string; subjectId: number; notes: Record<string, unknown>; createdAt: Date };
export async function recentActions(limit = 50): Promise<AuditEntry[]> {
  const { rows } = await pool.query(`SELECT a.id::int, a.action, a.subject_type, a.subject_id::int AS subject_id, a.notes, a.created_at,
      COALESCE(p.display_name, 'user ' || a.actor_id::text) AS actor_name
    FROM rr8_audit_actions a LEFT JOIN rr20_demo_profiles p ON p.user_id = a.actor_id
    ORDER BY a.id DESC LIMIT $1`, [limit]);
  return rows.map((row: Record<string, unknown>) => ({
    id: Number(row.id), action: String(row.action), actorName: String(row.actor_name),
    subjectType: String(row.subject_type), subjectId: Number(row.subject_id),
    notes: (row.notes ?? {}) as Record<string, unknown>, createdAt: row.created_at as Date,
  }));
}

export type BatchRow = { batchId: number; filename: string; importedAt: Date; acceptedCount: number; rejectedCount: number; batchHash: string; importedBy: string };
export async function recentBatches(limit = 20): Promise<BatchRow[]> {
  const { rows } = await pool.query(`SELECT b.id::int, b.filename, b.imported_at, b.accepted_count::int AS accepted_count,
      b.rejected_count::int AS rejected_count, b.batch_hash, COALESCE(p.display_name, 'user ' || b.imported_by::text) AS imported_by
    FROM rr8_import_batches b LEFT JOIN rr20_demo_profiles p ON p.user_id = b.imported_by
    ORDER BY b.id DESC LIMIT $1`, [limit]);
  return rows.map((row: Record<string, unknown>) => ({
    batchId: Number(row.id), filename: String(row.filename), importedAt: row.imported_at as Date,
    acceptedCount: Number(row.accepted_count), rejectedCount: Number(row.rejected_count),
    batchHash: String(row.batch_hash), importedBy: String(row.imported_by),
  }));
}

export type QuarantineRow = { userId: number; userName: string; reason: string; quarantinedAt: Date; quarantinedBy: string; liftedAt: Date | null; liftedBy: string | null };
export async function quarantineHistory(): Promise<QuarantineRow[]> {
  const { rows } = await pool.query(`SELECT q.user_id::int, COALESCE(p.display_name, 'user ' || q.user_id::text) AS user_name, q.reason,
      q.quarantined_at, q.lifted_at, COALESCE(pb.display_name, 'user ' || q.quarantined_by::text) AS quarantined_by,
      CASE WHEN q.lifted_by IS NULL THEN NULL ELSE COALESCE(pl.display_name, 'user ' || q.lifted_by::text) END AS lifted_by
    FROM rr8_quarantines q
    LEFT JOIN rr20_demo_profiles p ON p.user_id = q.user_id
    LEFT JOIN rr20_demo_profiles pb ON pb.user_id = q.quarantined_by
    LEFT JOIN rr20_demo_profiles pl ON pl.user_id = q.lifted_by
    ORDER BY q.quarantined_at DESC LIMIT 50`);
  return rows.map((row: Record<string, unknown>) => ({
    userId: Number(row.user_id), userName: String(row.user_name), reason: String(row.reason),
    quarantinedAt: row.quarantined_at as Date, quarantinedBy: String(row.quarantined_by),
    liftedAt: (row.lifted_at as Date | null) ?? null, liftedBy: row.lifted_by ? String(row.lifted_by) : null,
  }));
}

export type ApprovalReport = { approved: number; skipped: { reviewId: number; reason: string }[] };
export type BatchReport = { batch: BatchRow | null; rejectedRows: { line: number; reason: string }[]; pendingFromBatch: number; lastApproval: ApprovalReport | null };
// RR-18: the rejected-rows report for one batch, read back from the batch row and its
// audit entries so it still shows after the post-import redirect. RR-22: the latest
// bulk-approve outcome (including per-review skip reasons) survives the redirect the
// same way, because approveAllFromBatch audits it.
export async function batchReport(batchId: number): Promise<BatchReport> {
  const { rows } = await pool.query(`SELECT b.id::int, b.filename, b.imported_at, b.accepted_count::int AS accepted_count,
      b.rejected_count::int AS rejected_count, b.batch_hash, COALESCE(p.display_name, 'user ' || b.imported_by::text) AS imported_by,
      (SELECT count(*)::int FROM rr8_reviews r WHERE r.import_batch_id = b.id AND r.status = 'pending') AS pending_from_batch
    FROM rr8_import_batches b LEFT JOIN rr20_demo_profiles p ON p.user_id = b.imported_by WHERE b.id = $1`, [batchId]);
  if (!rows[0]) return { batch: null, rejectedRows: [], pendingFromBatch: 0, lastApproval: null };
  const row = rows[0] as Record<string, unknown>;
  const batch: BatchRow = {
    batchId: Number(row.id), filename: String(row.filename), importedAt: row.imported_at as Date,
    acceptedCount: Number(row.accepted_count), rejectedCount: Number(row.rejected_count),
    batchHash: String(row.batch_hash), importedBy: String(row.imported_by),
  };
  const audit = await pool.query(`SELECT action, notes FROM rr8_audit_actions
    WHERE action IN ('bulk_import', 'bulk_approve') AND subject_type = 'ImportBatch' AND subject_id = $1 ORDER BY id ASC`, [batchId]);
  let rejectedRows: { line: number; reason: string }[] = [];
  let lastApproval: ApprovalReport | null = null;
  for (const entry of audit.rows as { action: string; notes: Record<string, unknown> }[]) {
    if (entry.action === 'bulk_import') rejectedRows = (entry.notes.rejectedRows as { line: number; reason: string }[]) ?? [];
    else lastApproval = {
      approved: Number(entry.notes.approved ?? 0),
      skipped: (entry.notes.skipped as { reviewId: number; reason: string }[]) ?? [],
    };
  }
  return { batch, rejectedRows, pendingFromBatch: Number(row.pending_from_batch), lastApproval };
}
