import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// RR-36: provision-demo.sh drops its target database, so it refuses any target it
// did not make: a name outside rr20_*, or an existing database without the approved
// snapshot's conversion marker. Probes are disposable *_test databases on the test
// cluster; each refusal must leave the probe's sentinel row in place.
const run = promisify(execFile);
const APPROVED = '9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f';
const base = new URL(process.env.DATABASE_URL!);
const urlFor = (db: string) => { const url = new URL(base); url.pathname = `/${db}`; return url.toString(); };
const FOREIGN = 'rr20_rr36_foreign_test';
const OWNED = 'rr20_rr36_owned_test';
let admin: pg.Client;

async function provision(db: string) {
  try {
    await run('bash', ['website/provision-demo.sh'], {
      env: { ...process.env, RR20_DEMO_DB: db, RR20_DEMO_ADMIN_URL: urlFor('postgres'), RR20_DUMP: '/nonexistent/rr36.dump' },
    });
    return { code: 0, stderr: '' };
  } catch (error) {
    const failed = error as { code: number; stderr: string };
    return { code: failed.code, stderr: failed.stderr };
  }
}
async function sentinel(db: string) {
  const client = new pg.Client({ connectionString: urlFor(db) });
  await client.connect();
  try { return (await client.query('SELECT note FROM rr36_sentinel')).rows[0]?.note; } finally { await client.end(); }
}

beforeAll(async () => {
  admin = new pg.Client({ connectionString: urlFor('postgres') });
  await admin.connect();
  for (const db of [FOREIGN, OWNED]) {
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${db}`);
    const client = new pg.Client({ connectionString: urlFor(db) });
    await client.connect();
    await client.query(`CREATE TABLE rr36_sentinel (note text); INSERT INTO rr36_sentinel VALUES ('keep me')`);
    if (db === OWNED) await client.query(`CREATE TABLE rr8_conversion (source_sha256 text); INSERT INTO rr8_conversion VALUES ('${APPROVED}')`);
    await client.end();
  }
});
afterAll(async () => {
  for (const db of [FOREIGN, OWNED]) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.end();
});

describe('provision-demo.sh target guard (RR-36)', () => {
  it('refuses a database name outside rr20_*', async () => {
    for (const db of ['rr_test', 'postgres', 'rr20_demo; DROP DATABASE x', 'RR20_demo']) {
      const result = await provision(db);
      expect(result.code, db).not.toBe(0);
      expect(result.stderr, db).toContain('refusing database name');
    }
  });

  it('refuses to drop an existing database without the approved conversion marker', async () => {
    const result = await provision(FOREIGN);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('without this snapshot\'s conversion marker');
    expect(await sentinel(FOREIGN)).toBe('keep me');
  });

  it('lets a database it provisioned before through to the next check', async () => {
    const result = await provision(OWNED);
    // Past the guard, the missing dump stops it before any drop.
    expect(result.stderr).toContain('dump not found');
    expect(await sentinel(OWNED)).toBe('keep me');
  });
});
