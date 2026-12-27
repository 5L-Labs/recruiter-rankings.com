// RR-11: the store's integrity fingerprint. One command answers "did the migration or
// the restore change anything": per-table row counts, every constraint's validation
// state, and the full public surface — listings, published aggregates, quarterly
// trends and published recruiter responses for every target. Output is canonical
// JSON, byte-identical for identical states, so a before/after check is a sha256 or
// file diff, and the restore drill can run in CI with a single non-zero exit on any
// problem.
//
// Usage (from modern_app/):
//   DATABASE_URL=<disposable database> npx tsx scripts/verify-store.ts [--out <file>] [--require-replay]
// --require-replay turns a pending restore (rr_restore_pending rows, stamped by
// restore.sh, cleared by replay-moderation-log) into a hard failure: run it in any
// gate that decides whether a restored database may serve traffic.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import pool from '../src/lib/db';
import { anonymousFirmListing, anonymousListing, eligibleAggregates } from '../reviews/reviews';
import { quarterlyTrend } from '../reviews/trends';
import { publishedReplies } from '../reviews/replies';

const CORE_TABLES = ['rr8_slots', 'rr8_reviews', 'rr8_metrics', 'rr8_submissions',
  'rr8_moderation_decisions', 'rr8_reply_decisions', 'rr8_replies', 'rr8_reply_tokens',
  'rr8_quarantines', 'rr8_audit_actions'];

// restore.sh stamps rr_restore_pending; replay-moderation-log clears it. It is
// rehearsal tooling state, not store state, so it stays out of the canonical
// fingerprint (a restored database's fingerprint must stay byte-comparable with
// its backup-time one) and surfaces only through the summary and --require-replay.
export async function restorePendingCount(): Promise<number> {
  const exists = await pool.query(`SELECT to_regclass('public.rr_restore_pending') AS t`);
  if (!exists.rows[0]?.t) return 0;
  return Number((await pool.query('SELECT count(*)::int AS n FROM rr_restore_pending')).rows[0].n);
}

export type Fingerprint = {
  tables: Record<string, number>;
  constraints: { name: string; type: string; validated: boolean }[];
  publicState: {
    aggregates: Awaited<ReturnType<typeof eligibleAggregates>>;
    listings: unknown[];
    firmListings: unknown[];
    trends: { target: string; trend: Awaited<ReturnType<typeof quarterlyTrend>> }[];
    replies: { slug: string; published: Awaited<ReturnType<typeof publishedReplies>> }[];
  } | null;
  problems: string[];
};

export async function collectFingerprint(): Promise<Fingerprint> {
  const problems: string[] = [];
  const tables: Record<string, number> = {};
  for (const row of (await pool.query(`SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'rr_restore_pending'
      ORDER BY table_name`)).rows) {
    tables[row.table_name] = (await pool.query(`SELECT count(*)::int AS n FROM "${row.table_name}"`)).rows[0].n;
  }
  const constraints = (await pool.query(`SELECT conname AS name, contype AS type, convalidated AS validated
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY conname`))
    .rows.map((row: { name: string; type: string; validated: boolean }) =>
      ({ name: row.name, type: row.type, validated: row.validated }));
  for (const constraint of constraints)
    if (!constraint.validated) problems.push(`constraint ${constraint.name} is not validated`);
  for (const table of CORE_TABLES)
    if (!(table in tables)) problems.push(`missing core table ${table}`);
  // Fail closed: with any structural problem the public-surface queries cannot run,
  // and the problems list already says exactly what is wrong.
  if (problems.length)
    return { tables, constraints, publicState: null, problems };
  const slugs = (await pool.query(
    'SELECT public_slug FROM recruiters WHERE public_slug IS NOT NULL ORDER BY public_slug'))
    .rows.map(row => String(row.public_slug));
  const companyIds = (await pool.query('SELECT id::int AS id FROM companies ORDER BY id'))
    .rows.map(row => Number(row.id));
  const listings = [];
  for (const slug of slugs) listings.push(await anonymousListing(slug));
  const firmListings = [];
  for (const id of companyIds) firmListings.push(await anonymousFirmListing(id));
  const trends = [];
  for (const slug of slugs) trends.push({ target: `recruiter/${slug}`, trend: await quarterlyTrend('recruiter', slug) });
  for (const id of companyIds) trends.push({ target: `firm/${id}`, trend: await quarterlyTrend('firm', id) });
  // RR-15: the recruiter responses the profile actually renders, per listing. This
  // is the public surface a restore or migration could silently change — e.g. a
  // resurrected hidden response would reappear here (publishedReplies re-derives
  // visibility from the reply, its parent review, active quarantines, the
  // publication threshold and the owner's still-verified claim).
  const replies = [];
  for (const slug of slugs) replies.push({ slug, published: await publishedReplies(slug) });
  return { tables, constraints, publicState: { aggregates: await eligibleAggregates(), listings, firmListings, trends, replies }, problems };
}

async function main() {
  const outFlag = process.argv.indexOf('--out');
  const requireReplay = process.argv.includes('--require-replay');
  const fingerprint = await collectFingerprint();
  const pending = await restorePendingCount();
  if (pending > 0) {
    const warning = `${pending} restored backup(s) awaiting moderation replay (rr_restore_pending non-empty; ` +
      'the restore resurrected post-backup removals — run replay-moderation-log before serving traffic)';
    if (requireReplay) fingerprint.problems.push(warning);
    else console.error(`verify-store: WARNING: ${warning}`);
  }
  const json = JSON.stringify(fingerprint, null, 2);
  const sha256 = createHash('sha256').update(json).digest('hex');
  if (outFlag === -1) process.stdout.write(json + '\n');
  else await writeFile(process.argv[outFlag + 1], json + '\n');
  const summary = `verify-store: ${Object.keys(fingerprint.tables).length} tables, ` +
    `${fingerprint.constraints.length} constraints, sha256 ${sha256}` +
    (fingerprint.problems.length ? `, PROBLEMS: ${fingerprint.problems.join('; ')}` : ', no problems');
  (outFlag === -1 ? console.error : console.log)(summary);
  await pool.end();
  if (fingerprint.problems.length) process.exit(1);
}

if (process.argv[1] && process.argv[1].endsWith('verify-store.ts')) {
  main().catch(error => {
    console.error(`verify-store: ${error.message}`);
    process.exit(1);
  });
}
