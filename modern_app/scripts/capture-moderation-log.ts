// RR-11 deletion replay, capture half. The mutation-log tables in the store —
// rr8_moderation_decisions, rr8_reply_decisions, rr8_quarantines, rr8_audit_actions —
// are the complete record of post-backup removals, approvals, quarantines, lifts and
// hard deletes (permanentlyDelete writes an audit tombstone), and since RR-15 also of
// reply approvals, hides, unhides and removals. A restore from an older backup
// resurrects the pre-deletion state, so replay needs those rows; but they live in
// the same database the backup came from, so they must be captured off-box. This
// command captures the delta since a timestamp (normally the backup's) into one
// integrity-checked JSON file. In real operation the same delta would be shipped
// continuously (owner approval required, see docs/BACKUP-RESTORE.md); the rehearsal
// runs it by hand after each mutation burst.
//
// Usage (from modern_app/):
//   DATABASE_URL=<live database> npx tsx scripts/capture-moderation-log.ts --since <ISO8601> --out <file>
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import pool from '../src/lib/db';
import type { PoolClient } from 'pg';

export type ModerationLogCapture = {
  schema: 'rr11-moderation-log/2';
  since: string;
  database: string;
  rows: {
    moderationDecisions: { id: number; reviewId: number; moderatorId: number; decision: string; decidedAt: string }[];
    replyDecisions: { id: number; replyId: number; moderatorId: number; decision: string; decidedAt: string }[];
    quarantines: { id: number; userId: number; reason: string; quarantinedBy: number; quarantinedAt: string; liftedAt: string | null; liftedBy: number | null }[];
    auditActions: { id: number; action: string; actorId: number; subjectType: string; subjectId: number; notes: unknown; createdAt: string }[];
  };
  sha256: string;
};

export function captureSha256(rows: ModerationLogCapture['rows']): string {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export async function collectLogDelta(client: PoolClient, since: Date): Promise<ModerationLogCapture> {
  const decisions = await client.query(`SELECT id::int, review_id::int, moderator_id::int, decision, decided_at
    FROM rr8_moderation_decisions WHERE decided_at > $1 ORDER BY id`, [since]);
  // RR-15: reply moderation decisions are part of the same deletion history — a
  // restored backup would resurrect a hidden or removed recruiter response as
  // pending, and with the response public on the profile that is a moderation
  // decision silently undone, exactly like a resurrected review.
  const replyDecisions = await client.query(`SELECT id::int, reply_id::int, moderator_id::int, decision, decided_at
    FROM rr8_reply_decisions WHERE decided_at > $1 ORDER BY id`, [since]);
  // A lift is an UPDATE of an existing rr8_quarantines row, so a quarantine that
  // started before `since` and was lifted after it is post-backup moderation too:
  // the row must be captured or the restored copy keeps the quarantine active
  // (audited finding: the lift, and with it the re-approval, was silently lost).
  const quarantines = await client.query(`SELECT id::int, user_id::int, reason, quarantined_by::int,
    quarantined_at, lifted_at, lifted_by::int FROM rr8_quarantines
    WHERE quarantined_at > $1 OR lifted_at > $1 ORDER BY id`, [since]);
  const audit = await client.query(`SELECT id::int, action, actor_id::int, subject_type, subject_id::int,
    notes, created_at FROM rr8_audit_actions WHERE created_at > $1 ORDER BY id`, [since]);
  const rows = {
    moderationDecisions: decisions.rows.map(row => ({
      id: row.id, reviewId: row.review_id, moderatorId: row.moderator_id,
      decision: row.decision, decidedAt: new Date(row.decided_at).toISOString(),
    })),
    replyDecisions: replyDecisions.rows.map(row => ({
      id: row.id, replyId: row.reply_id, moderatorId: row.moderator_id,
      decision: row.decision, decidedAt: new Date(row.decided_at).toISOString(),
    })),
    quarantines: quarantines.rows.map(row => ({
      id: row.id, userId: row.user_id, reason: row.reason, quarantinedBy: row.quarantined_by,
      quarantinedAt: new Date(row.quarantined_at).toISOString(),
      liftedAt: row.lifted_at ? new Date(row.lifted_at).toISOString() : null,
      liftedBy: row.lifted_by ?? null,
    })),
    auditActions: audit.rows.map(row => ({
      id: row.id, action: row.action, actorId: row.actor_id, subjectType: row.subject_type,
      subjectId: row.subject_id, notes: row.notes, createdAt: new Date(row.created_at).toISOString(),
    })),
  };
  const database = (await client.query('SELECT current_database() AS name')).rows[0].name;
  return { schema: 'rr11-moderation-log/2', since: since.toISOString(), database, rows, sha256: captureSha256(rows) };
}

async function main() {
  const args = process.argv.slice(2);
  const need = (flag: string) => {
    const index = args.indexOf(flag);
    if (index === -1 || !args[index + 1]) throw new Error(`required flag ${flag} <value> missing`);
    return args[index + 1];
  };
  const since = new Date(need('--since'));
  if (Number.isNaN(since.getTime())) throw new Error('--since must be an ISO8601 timestamp');
  const client = await pool.connect();
  try {
    const capture = await collectLogDelta(client, since);
    await writeFile(need('--out'), JSON.stringify(capture, null, 2) + '\n');
    console.log(`capture-moderation-log: ${capture.rows.moderationDecisions.length} decisions, ` +
      `${capture.rows.replyDecisions.length} reply decisions, ${capture.rows.quarantines.length} quarantines, ` +
      `${capture.rows.auditActions.length} audit actions since ${capture.since} from ${capture.database}; sha256 ${capture.sha256}`);
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1]?.endsWith('capture-moderation-log.ts')) {
  main().catch(error => {
    console.error(`capture-moderation-log: ${error.message}`);
    process.exit(1);
  });
}
