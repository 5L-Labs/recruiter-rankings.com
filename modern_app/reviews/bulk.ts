import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../src/lib/db';
import { UserError } from '../src/lib/user-error';
import { DIMENSIONS, OUTCOMES, moderate, quarantined, storeSubmission, transaction, validDate, type Actor, type Target } from './reviews';

// RR-18 bulk import: a moderator uploads a CSV of synthetic reviews. Every row is validated;
// valid rows land pending through the same store write path as a live submission, rejected
// rows are reported with line numbers and reasons, and re-uploading the same file is a no-op.
export const COLUMNS = ['target_kind', 'target', 'contributor', 'overall', 'occurred_at', 'outcome', 'would_recommend', ...DIMENSIONS] as const;
export const MAX_ROWS = 5000;
export const MAX_BYTES = 1_000_000;

export type RejectedRow = { line: number; reason: string };
export type ImportReport = {
  batchId: number;
  batchHash: string;
  duplicateBatch: boolean;
  accepted: number;
  rejected: RejectedRow[];
};

// Minimal RFC 4180 parsing: quoted fields, escaped quotes, CRLF or LF row ends.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const endRow = () => {
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      endRow();
      field = '';
    } else field += char;
  }
  row.push(field);
  endRow();
  return rows;
}

async function resolveTarget(client: PoolClient, kind: string, key: string): Promise<Target> {
  if (kind === 'recruiter') {
    const found = await client.query('SELECT id FROM recruiters WHERE public_slug = $1', [key]);
    if (!found.rowCount) throw new UserError(`unknown recruiter "${key}"`);
    return { kind: 'recruiter', id: Number(found.rows[0].id) };
  }
  if (kind === 'firm') {
    if (!/^\d+$/.test(key)) throw new UserError('firm id must be a number');
    const found = await client.query('SELECT id FROM companies WHERE id = $1', [Number(key)]);
    if (!found.rowCount) throw new UserError(`unknown firm "${key}"`);
    return { kind: 'firm', id: Number(found.rows[0].id) };
  }
  throw new UserError('target_kind must be recruiter or firm');
}

async function resolveContributor(client: PoolClient, reference: string): Promise<number> {
  const found = await client.query('SELECT id, role FROM users WHERE email_hmac = $1', [reference]);
  if (!found.rowCount) throw new UserError('unknown contributor');
  if (found.rows[0].role !== 'candidate') throw new UserError('contributor is not a reviewer');
  const userId = Number(found.rows[0].id);
  if (await quarantined(client, userId)) throw new UserError('contributor is quarantined');
  return userId;
}

function parseRating(cells: string[], at: (name: string) => number) {
  const overall = cells[at('overall')];
  if (!/^[1-5]$/.test(overall)) throw new UserError('overall must be an integer from 1 to 5');
  const dimensions: Record<string, number> = {};
  for (const dimension of DIMENSIONS) {
    const value = cells[at(dimension)];
    if (value === '') continue;
    if (!/^[1-5]$/.test(value)) throw new UserError(`${dimension} must be an integer from 1 to 5`);
    dimensions[dimension] = Number(value);
  }
  if (!Object.keys(dimensions).length) throw new UserError('at least one dimension score is required');
  const occurredAt = cells[at('occurred_at')];
  if (occurredAt !== '' && !validDate(occurredAt)) throw new UserError('invalid occurred date (YYYY-MM-DD)');
  const outcome = cells[at('outcome')];
  if (outcome !== '' && !(OUTCOMES as readonly string[]).includes(outcome)) throw new UserError('invalid outcome');
  const wouldRecommend = cells[at('would_recommend')];
  if (wouldRecommend !== '' && wouldRecommend !== 'true' && wouldRecommend !== 'false') throw new UserError('would_recommend must be true or false');
  return {
    rating: Number(overall),
    dimensions,
    occurredAt: occurredAt === '' ? undefined : occurredAt,
    outcome: outcome === '' ? undefined : outcome,
    wouldRecommend: wouldRecommend === '' ? undefined : wouldRecommend === 'true',
  };
}

export async function importCsv(actor: Actor, filename: string, csv: string): Promise<ImportReport> {
  if (actor.role !== 'moderator') throw new UserError('Forbidden');
  if (Buffer.byteLength(csv, 'utf8') > MAX_BYTES) throw new UserError('CSV is larger than 1MB');
  const batchHash = createHash('sha256').update(csv, 'utf8').digest('hex');
  const known = await pool.query('SELECT id::int, accepted_count, rejected_count FROM rr8_import_batches WHERE batch_hash = $1', [batchHash]);
  if (known.rowCount) {
    const previous = known.rows[0];
    return {
      batchId: previous.id, batchHash, duplicateBatch: true, accepted: 0,
      rejected: [{ line: 0, reason: `This exact batch was already imported (id ${previous.id}: ${previous.accepted_count} accepted, ${previous.rejected_count} rejected). Nothing was imported again.` }],
    };
  }
  const table = parseCsv(csv);
  if (table.length < 2) throw new UserError('CSV needs a header row and at least one data row');
  const header = table[0].map(column => column.trim());
  const expected = [...COLUMNS];
  if (header.length !== expected.length || header.some((column, index) => column !== expected[index]))
    throw new UserError(`Header must be exactly these columns, in order: ${expected.join(', ')}`);
  if (table.length - 1 > MAX_ROWS) throw new UserError(`CSV exceeds the ${MAX_ROWS} row limit`);
  const at = (name: string) => header.indexOf(name);
  const rejected: RejectedRow[] = [];
  let accepted = 0;
  const batchId = await transaction(async client => {
    const batch = await client.query(`INSERT INTO rr8_import_batches (batch_hash, filename, imported_by, accepted_count, rejected_count)
      VALUES ($1, $2, $3, 0, 0) RETURNING id`, [batchHash, filename.slice(0, 200), actor.userId]);
    const id = Number(batch.rows[0].id);
    for (let i = 1; i < table.length; i++) {
      const line = i + 1;
      try {
        const cells = table[i];
        if (cells.length !== header.length) throw new UserError(`expected ${header.length} columns, found ${cells.length}`);
        const target = await resolveTarget(client, cells[at('target_kind')], cells[at('target')]);
        const contributor = await resolveContributor(client, cells[at('contributor')]);
        await storeSubmission(client, contributor, target, parseRating(cells, at), id);
        accepted++;
      } catch (error) {
        rejected.push({ line, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    await client.query('UPDATE rr8_import_batches SET accepted_count = $1, rejected_count = $2 WHERE id = $3', [accepted, rejected.length, id]);
    await client.query(`INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
      VALUES ('bulk_import', $1, 'ImportBatch', $2, $3)`,
      [actor.userId, id, JSON.stringify({ hash: batchHash, filename: filename.slice(0, 200), accepted, rejected: rejected.length, rejectedRows: rejected })]);
    return id;
  });
  return { batchId, batchHash, duplicateBatch: false, accepted, rejected };
}

// Approve every still-pending review of one batch, each through the audited moderation path.
// Reviews that fail moderation are skipped with the store's reason, never silently dropped;
// the outcome is audited so the report survives the redirect back to the batch page.
export async function approveAllFromBatch(
  actor: Actor,
  batchId: number,
): Promise<{ approved: number; skipped: { reviewId: number; reason: string }[] }> {
  if (actor.role !== 'moderator') throw new UserError('Forbidden');
  const pending = await pool.query(`SELECT r.id::int AS id FROM rr8_reviews r
    WHERE r.import_batch_id = $1 AND r.status = 'pending' ORDER BY r.id`, [batchId]);
  let approved = 0;
  const skipped: { reviewId: number; reason: string }[] = [];
  for (const row of pending.rows) {
    try {
      await moderate(actor, row.id, 'approve');
      approved++;
    } catch (error) {
      skipped.push({ reviewId: row.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  await pool.query(`INSERT INTO rr8_audit_actions (action, actor_id, subject_type, subject_id, notes)
    VALUES ('bulk_approve', $1, 'ImportBatch', $2, $3)`,
    [actor.userId, batchId, JSON.stringify({ approved, skipped })]);
  return { approved, skipped };
}
