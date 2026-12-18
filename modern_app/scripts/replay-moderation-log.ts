// RR-11 deletion replay, apply half. Restoring a backup resurrects every review
// that was removed or hard-deleted after the backup was taken. The store logs all
// of those mutations (decisions, quarantines including lifts, audit actions, and
// the permanent_delete tombstones rr8/reviews.ts writes), and capture-moderation-log
// ships the post-backup delta off-box. This command applies such a capture to a
// restored database in one transaction, in three steps:
//   1. the captured log rows are inserted verbatim (original ids and timestamps),
//      so the restored database ends with the same decision/quarantine history as
//      the live one; the id sequences are advanced past the inserted ids.
//   2. the logged data effects are re-applied in the order they happened:
//      permanent_delete tombstones delete the review (same cascades as the store's
//      permanentlyDelete), quarantines that started after the capture's --since
//      demote the user's approved reviews to pending (same as the store's
//      quarantine side effect; a quarantine captured only for its post-backup lift
//      predates the backup, so its demotion is already inside the copy and only
//      the lift replays), and decisions set the review to its decided status. Net
//      states, not per-store-call transitions: a review that was approved and
//      later demoted ends pending, like the live one.
//   3. one rr8_audit_actions row (action 'restore_replay') records the log's sha256,
//      so re-running with the same log refuses instead of re-applying effects.
//   4. any rr_restore_pending rows that restore.sh stamped are cleared, so the
//      restored database only becomes servable (verify-store --require-replay)
//      at the same moment its moderation history is back.
// New submissions, edits and bulk imports made after the backup are not logged here
// and revert to the backup point — that is the documented RPO (docs/BACKUP-RESTORE.md).
//
// Usage (from modern_app/):
//   DATABASE_URL=<restored database> npx tsx scripts/replay-moderation-log.ts --log <file> [--actor <user id>]
// --actor defaults to the owner moderator recorded in rr20_demo_owner_moderator.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import pool from '../src/lib/db';
import type { PoolClient } from 'pg';
import type { ModerationLogCapture } from './capture-moderation-log';

export type ReplaySummary = {
  inserted: { moderationDecisions: number; quarantines: number; auditActions: number };
  effects: { deletions: number; demotions: number; statusUpdates: number };
  replayAuditId: number;
  clearedRestoreMarkers: number;
};

const STORE_TABLE = "SELECT to_regclass('public.rr8_slots') AS t";

export function replaySha256(capture: ModerationLogCapture): string {
  return createHash('sha256').update(JSON.stringify(capture.rows)).digest('hex');
}

async function defaultActor(client: PoolClient): Promise<number | null> {
  // The rehearsal and production databases record the owner moderator; a bare
  // scratch store has none, so the caller must pass --actor there.
  const owner = await client.query(`SELECT user_id::int FROM rr20_demo_owner_moderator LIMIT 1`);
  return owner.rows[0]?.user_id ?? null;
}

function bumpSequence(client: PoolClient, table: string): Promise<void> {
  return client.query(
    `SELECT setval(pg_get_serial_sequence($1, 'id'), (SELECT max(id) FROM ${table}))`, [table],
  ).then(() => undefined);
}

function decidedStatus(decision: string): 'approved' | 'removed' {
  if (decision === 'approve') return 'approved';
  if (decision === 'remove') return 'removed';
  throw new Error(`unknown decision ${decision} in log`);
}

export async function replayLog(logPath: string, actorId?: number): Promise<ReplaySummary> {
  const capture: ModerationLogCapture = JSON.parse(await readFile(logPath, 'utf8'));
  if (capture.schema !== 'rr11-moderation-log/1') throw new Error('unrecognized log schema; expected rr11-moderation-log/1');
  const sha256 = replaySha256(capture);
  if (sha256 !== capture.sha256) throw new Error(`log failed its integrity check: sha256 ${sha256} != recorded ${capture.sha256}`);

  const client = await pool.connect();
  try {
    if (!(await client.query(STORE_TABLE)).rows[0]?.t) {
      throw new Error('rr8 store tables not found; DATABASE_URL must point at the restored database');
    }
    await client.query('BEGIN');
    const already = await client.query(
      `SELECT 1 FROM rr8_audit_actions WHERE action = 'restore_replay' AND notes->>'sha256' = $1 LIMIT 1`, [sha256]);
    if (already.rows.length > 0) throw new Error(`this log was already replayed (restore_replay sha256 ${sha256})`);

    const inserted = { moderationDecisions: 0, quarantines: 0, auditActions: 0 };
    for (const decision of capture.rows.moderationDecisions) {
      const result = await client.query(
        `INSERT INTO rr8_moderation_decisions (id, review_id, moderator_id, decision, decided_at)
         OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
        [decision.id, decision.reviewId, decision.moderatorId, decision.decision, decision.decidedAt]);
      inserted.moderationDecisions += result.rowCount ?? 0;
    }
    for (const quarantine of capture.rows.quarantines) {
      // Upsert: a quarantine that started before the backup already exists in the
      // restored copy with lifted_at still NULL; the capture holds its lift, and
      // only refreshing lifted_at/lifted_by restores the live end state (audited
      // finding: DO NOTHING kept the quarantine active forever). reason and the
      // quarantined-at columns never change after insert, so they are carried
      // unchanged either way.
      const result = await client.query(
        `INSERT INTO rr8_quarantines (id, user_id, reason, quarantined_by, quarantined_at, lifted_at, lifted_by)
         OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET lifted_at = EXCLUDED.lifted_at, lifted_by = EXCLUDED.lifted_by`,
        [quarantine.id, quarantine.userId, quarantine.reason, quarantine.quarantinedBy,
          quarantine.quarantinedAt, quarantine.liftedAt, quarantine.liftedBy]);
      inserted.quarantines += result.rowCount ?? 0;
    }
    for (const action of capture.rows.auditActions) {
      const result = await client.query(
        `INSERT INTO rr8_audit_actions (id, action, actor_id, subject_type, subject_id, notes, created_at)
         OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
        [action.id, action.action, action.actorId, action.subjectType, action.subjectId,
          action.notes ?? null, action.createdAt]);
      inserted.auditActions += result.rowCount ?? 0;
    }
    if (capture.rows.moderationDecisions.length > 0) await bumpSequence(client, 'rr8_moderation_decisions');
    if (capture.rows.quarantines.length > 0) await bumpSequence(client, 'rr8_quarantines');
    if (capture.rows.auditActions.length > 0) await bumpSequence(client, 'rr8_audit_actions');

    // Re-apply data effects in the order they happened. Timestamps were recorded
    // by clock_timestamp(), so distinct store calls have distinct values; the rank
    // and id only stabilize a same-instant tie.
    type Event = { at: number; rank: number; id: number; apply: () => Promise<number> };
    const events: Event[] = [];
    for (const decision of capture.rows.moderationDecisions) {
      const status = decidedStatus(decision.decision);
      events.push({
        at: Date.parse(decision.decidedAt), rank: 0, id: decision.id,
        apply: () => client.query(
          `UPDATE rr8_reviews SET status = $2 WHERE id = $1 AND status <> $2`,
          [decision.reviewId, status],
        ).then(result => result.rowCount ?? 0),
      });
    }
    for (const quarantine of capture.rows.quarantines) {
      // The demotion re-runs only when the quarantine started after the backup:
      // a row captured solely for its lift started before the backup, so its
      // demotion is already inside the restored copy, and anything the
      // moderator approved between that quarantine and the backup is inside the
      // copy too but not in the capture — replaying the old demotion would wipe
      // that approval out (audited finding: re-approvals under an active
      // quarantine were reverted on replay). Such rows contribute only the
      // lifted_at/lifted_by upsert above.
      if (Date.parse(quarantine.quarantinedAt) > Date.parse(capture.since)) {
        events.push({
          at: Date.parse(quarantine.quarantinedAt), rank: 1, id: quarantine.id,
          // Same demotion the store applies in quarantine(): a quarantined user's
          // approved reviews leave the public aggregates (return to pending).
          apply: () => client.query(
            `UPDATE rr8_reviews SET status = 'pending'
               WHERE status = 'approved' AND id IN (
                 SELECT s.current_review_id FROM rr8_slots s
                 WHERE s.contributor_id = $1 AND s.current_review_id IS NOT NULL)`,
            [quarantine.userId],
          ).then(result => result.rowCount ?? 0),
        });
      }
    }
    for (const action of capture.rows.auditActions) {
      if (action.action !== 'permanent_delete') continue;
      events.push({
        at: Date.parse(action.createdAt), rank: 2, id: action.id,
        // permanentlyDelete's tombstone: the review row goes away, its metrics
        // cascade, and the slot's pointer is nulled by the FK ON DELETE SET NULL.
        apply: () => client.query(`DELETE FROM rr8_reviews WHERE id = $1`, [action.subjectId])
          .then(result => result.rowCount ?? 0),
      });
    }
    events.sort((a, b) => a.at - b.at || a.rank - b.rank || a.id - b.id);
    const effects = { deletions: 0, demotions: 0, statusUpdates: 0 };
    for (const event of events) {
      const changed = await event.apply();
      if (event.rank === 0) effects.statusUpdates += changed;
      else if (event.rank === 1) effects.demotions += changed;
      else effects.deletions += changed;
    }

    const actor = actorId ?? (await defaultActor(client));
    if (!actor) throw new Error('no actor: pass --actor <user id> or seed rr20_demo_owner_moderator');
    const provenance = await client.query(
      `INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
       VALUES ('restore_replay', $1, 'Database', 0, $2) RETURNING id::int`,
      [actor, JSON.stringify({
        sha256, log: basename(logPath), since: capture.since,
        capturedFrom: capture.database, inserted, effects,
      })]);
    // Same transaction: a database restored by restore.sh carries rr_restore_pending
    // rows until a replay commits, and verify-store --require-replay refuses to
    // bless such a database for traffic. Clearing the marker here means the database
    // only becomes servable exactly when the moderation history is back.
    let clearedRestoreMarkers = 0;
    if ((await client.query(`SELECT to_regclass('public.rr_restore_pending') AS t`)).rows[0]?.t) {
      const cleared = await client.query('DELETE FROM rr_restore_pending');
      clearedRestoreMarkers = cleared.rowCount ?? 0;
    }
    await client.query('COMMIT');
    return { inserted, effects, replayAuditId: provenance.rows[0].id, clearedRestoreMarkers };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const need = (flag: string) => {
    const index = args.indexOf(flag);
    if (index === -1 || !args[index + 1]) throw new Error(`required flag ${flag} <value> missing`);
    return args[index + 1];
  };
  const logPath = need('--log');
  const actorIndex = args.indexOf('--actor');
  const actorId = actorIndex === -1 ? undefined : Number(args[actorIndex + 1]);
  const summary = await replayLog(logPath, Number.isFinite(actorId) ? actorId : undefined);
  await pool.end();
  console.log(`replay-moderation-log: inserted ${summary.inserted.moderationDecisions} decisions, ` +
    `${summary.inserted.quarantines} quarantines, ${summary.inserted.auditActions} audit actions; ` +
    `re-applied ${summary.effects.statusUpdates} status updates, ${summary.effects.demotions} demotions, ` +
    `${summary.effects.deletions} deletions (audit action id ${summary.replayAuditId})`);
  if (summary.clearedRestoreMarkers > 0)
    console.log(`replay-moderation-log: cleared ${summary.clearedRestoreMarkers} rr_restore_pending marker(s); ` +
      'the restored database is now eligible for traffic');
}

if (process.argv[1]?.endsWith('replay-moderation-log.ts')) {
  main().catch(error => {
    console.error(`replay-moderation-log: ${error.message}`);
    process.exit(1);
  });
}
