#!/usr/bin/env node
// Smallest forward-migration mechanism that works (RR-11). The preview stack has no
// migration path of its own: preview-seed.mjs applies one committed snapshot into an
// empty database, and preview-reseed.mjs resets a dirtied database back to it. A
// database that is already deployed on an older schema can therefore only move
// forward through these numbered SQL files. See docs/BACKUP-RESTORE.md for the whole
// procedure (migrate, verify, backup, restore, replay, rollback).
//
// Rules:
//   - Files in ../migrations are named NNNN-<slug>.sql, applied in filename order.
//   - The applied ledger is the rr_schema_migrations table in the target database.
//   - Each pending migration runs in its own transaction: a failing migration rolls
//     back completely and leaves the schema untouched, and migrations before it stay
//     applied. Fix the failing file (or restore, see the runbook) and run again.
//   - A database seeded from a snapshot regenerated at head already has every
//     migration's changes: run once with --baseline to record them as applied
//     without executing. The committed preview snapshot predates migrations
//     0002-0006, so its baseline records 0001 and refuses at 0002 — expected on a
//     stale snapshot — and the plain migrate that follows applies the rest for real.
//     Baseline is fail-closed about it: every pending migration must carry a
//     `-- verify:` line whose SQL proves the migration's effect is already present,
//     and a migration that cannot prove it refuses to be baselined (run it instead
//     with a plain migrate, or add the verify line).
//   - The run holds a session advisory lock, so two runners started together
//     serialize instead of both applying the same migration.
//   - Fail-closed, like the rest of the stack: refuses a database without the RR-8
//     store tables, refuses an empty migrations directory, exits non-zero on failure.
//
// Usage (from modern_app/):
//   DATABASE_URL=<disposable database> node scripts/migrate.mjs [--baseline] [--dir <migrations dir>]
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DEFAULT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const ADVISORY_LOCK = "SELECT pg_advisory_lock(hashtext('rr11:migrate'))";

export async function listMigrations(dir) {
  const entries = await readdir(dir);
  return entries.filter(name => /^\d{4}-.+\.sql$/.test(name)).sort();
}

// A migration's `-- verify: <sql>` line is baseline's evidence that the migration's
// effect is already present; the SQL must return exactly one row whose first column
// is true. Anything else (missing line, error, false) means the migration is NOT
// already applied and must not be recorded as if it were.
async function baselineVerified(client, sql, name) {
  const line = sql.split('\n').find(line => line.startsWith('-- verify:'));
  if (!line)
    throw new Error(`migration ${name} has no '-- verify:' line, so a baseline cannot prove it is already applied; ` +
      'run it with a plain migrate, or add the line');
  const check = line.replace(/^-- verify:\s*/, '').trim();
  const result = await client.query(check);
  const ok = result.rowCount === 1 && result.rows[0] && Object.values(result.rows[0])[0] === true;
  return ok;
}

export async function runMigrations(client, dir, { baseline = false } = {}) {
  if (!(await client.query(`SELECT to_regclass('public.rr8_slots') AS slots`)).rows[0].slots)
    throw new Error('the database has no rr8_slots table; refusing to migrate a database the RR stack does not own');
  const names = await listMigrations(dir);
  if (!names.length) throw new Error(`no NNNN-*.sql migrations found in ${dir}`);
  // Serialize concurrent runners: the second waits here until the first commits,
  // then sees its ledger rows and applies nothing a second time.
  await client.query(ADVISORY_LOCK);
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS rr_schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
    const applied = new Set((await client.query('SELECT name FROM rr_schema_migrations')).rows.map(row => row.name));
    const pending = names.filter(name => !applied.has(name));
    if (baseline) {
      for (const name of pending) {
        const sql = await readFile(join(dir, name), 'utf8');
        if (!(await baselineVerified(client, sql, name)))
          throw new Error(`baseline refuses to record ${name}: its verify check did not confirm the migration is already applied; ` +
            'run a plain migrate to apply it for real');
        await client.query('INSERT INTO rr_schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING', [name]);
      }
      return { mode: 'baseline', recorded: pending.length, skipped: names.length - pending.length };
    }
    for (const name of pending) {
      const sql = await readFile(join(dir, name), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO rr_schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${name} failed and rolled back; nothing from it was applied: ${error.message}`);
      }
    }
    return { mode: 'apply', applied: pending.length, skipped: names.length - pending.length };
  } finally {
    // Best-effort: if the session died the lock is gone with it anyway, and this
    // must not mask the error that got us here.
    await client.query("SELECT pg_advisory_unlock(hashtext('rr11:migrate'))").catch(() => undefined);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const baseline = args.includes('--baseline');
  const dirFlag = args.indexOf('--dir');
  const dir = dirFlag === -1 ? DEFAULT_DIR : args[dirFlag + 1];
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must name the database to migrate');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const result = await runMigrations(client, dir, { baseline });
    const count = result.mode === 'baseline' ? result.recorded : result.applied;
    const verb = result.mode === 'baseline' ? 'recorded as applied (baseline)' : 'applied';
    console.log(`migrate: ${verb} ${count}, already applied ${result.skipped}`);
  } finally {
    await client.end();
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`migrate: ${error.message}`);
    process.exit(1);
  });
}
