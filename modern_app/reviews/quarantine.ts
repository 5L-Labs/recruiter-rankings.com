import type { PoolClient } from 'pg';
import { UserError } from '../src/lib/user-error';
import { invalidatePublicAggregates, quarantined, transaction, type Actor } from './reviews';

function audit(client: PoolClient, action: string, actor: Actor, subjectId: number, notes: Record<string, unknown>) {
  return client.query(`INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
    VALUES ($1, $2, 'User', $3, $4)`, [action, actor.userId, subjectId, JSON.stringify(notes)]);
}

// RR-19 quarantine: a moderator excludes every contribution of one account from public
// aggregates and blocks its new submissions until a moderator lifts the quarantine.
// Quarantined reviews become pending again; lifting does not republish them, so only
// reviews a moderator explicitly approves return to public aggregates.
export async function quarantine(actor: Actor, userId: number, reason: string): Promise<number> {
  if (actor.role !== 'moderator') throw new UserError('Forbidden');
  const trimmed = reason.trim();
  if (!trimmed) throw new UserError('Reason required');
  const id = await transaction(async client => {
    const subject = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!subject.rowCount) throw new UserError('Not found');
    if (await quarantined(client, userId)) throw new UserError('Already quarantined');
    const demoted = await client.query(`UPDATE rr8_reviews SET status = 'pending' WHERE status = 'approved' AND id IN (
      SELECT s.current_review_id FROM rr8_slots s WHERE s.contributor_id = $1 AND s.current_review_id IS NOT NULL) RETURNING id`, [userId]);
    const row = await client.query('INSERT INTO rr8_quarantines (user_id, reason, quarantined_by) VALUES ($1, $2, $3) RETURNING id',
      [userId, trimmed, actor.userId]);
    await audit(client, 'quarantine', actor, userId, { reason: trimmed, demoted: demoted.rowCount });
    return Number(row.rows[0].id);
  });
  // Quarantining demotes every approved review of the account, so public aggregates
  // change here; the next directory read must see the smaller numbers.
  invalidatePublicAggregates();
  return id;
}

export async function liftQuarantine(actor: Actor, userId: number): Promise<void> {
  if (actor.role !== 'moderator') throw new UserError('Forbidden');
  await transaction(async client => {
    const subject = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (!subject.rowCount) throw new UserError('Not found');
    if (!(await quarantined(client, userId))) throw new UserError('Not quarantined');
    await client.query('UPDATE rr8_quarantines SET lifted_at = clock_timestamp(), lifted_by = $1 WHERE user_id = $2 AND lifted_at IS NULL',
      [actor.userId, userId]);
    await audit(client, 'quarantine_lift', actor, userId, { restored: 'pending moderation approval' });
  });
  // Lifting republishes nothing on its own (the demoted reviews stay pending), so this
  // is belt-and-braces symmetry with quarantine: no stale window can outlive the pair.
  invalidatePublicAggregates();
}
