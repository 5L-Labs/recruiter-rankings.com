import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dropTestTables } from '../src/test/db-guard';
import pg from 'pg';
import { APPROVED_SOURCE_SHA256, verifySyntheticStore } from './synthetic-store';

// RR-33: the demo startup gate. These tests run against the shared disposable
// test database and manage the marker row the gate reads — the same contract
// reviews/convert.sql writes and seed/preview-seed.mjs verifies on every boot: a
// single rr8_conversion row whose source_sha256 names the approved dump. Every
// failure mode must close the gate (missing table, empty table, a foreign
// marker, an unreachable database), and the approved marker alone opens it.

const DATABASE_URL = process.env.DATABASE_URL as string;

// The full contract table also carries the conversion counts; the gate reads
// only source_sha256, but the fixture keeps the real shape so it matches a
// genuinely converted store.
const MARKER_TABLE = `
  CREATE TABLE rr8_conversion (
    id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    source_sha256 character varying(64) NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
    converted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    legacy_reviews integer NOT NULL,
    kept_reviews integer NOT NULL,
    deduped_reviews integer NOT NULL,
    approved_reviews integer NOT NULL,
    pending_reviews integer NOT NULL,
    metrics_kept integer NOT NULL
  )`;

const MARKER_ROW = [APPROVED_SOURCE_SHA256, 166, 160, 6, 153, 7, 370];

let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
});
afterAll(async () => {
  await dropTestTables(client, { base: false, extra: ['rr8_conversion'] });
  await client.end();
});

beforeEach(async () => {
  await dropTestTables(client, { base: false, extra: ['rr8_conversion'] });
  await client.query(MARKER_TABLE);
  await client.query(
    `INSERT INTO rr8_conversion
       (source_sha256, legacy_reviews, kept_reviews, deduped_reviews, approved_reviews, pending_reviews, metrics_kept)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    MARKER_ROW,
  );
});

describe('synthetic store gate', () => {
  it('opens for the approved conversion marker', async () => {
    expect(await verifySyntheticStore(DATABASE_URL)).toEqual({ ok: true });
  });

  it('closes on a conversion marker from a different snapshot', async () => {
    const foreign = 'b'.repeat(64);
    await client.query('UPDATE rr8_conversion SET source_sha256 = $1', [foreign]);
    const check = await verifySyntheticStore(DATABASE_URL);
    expect(check).toMatchObject({ ok: false });
    expect((check as { reason: string }).reason).toContain(foreign);
  });

  it('closes on an empty marker table', async () => {
    await client.query('DELETE FROM rr8_conversion');
    const check = await verifySyntheticStore(DATABASE_URL);
    expect(check).toMatchObject({ ok: false });
    expect((check as { reason: string }).reason).toContain('empty');
  });

  it('closes when the marker table is absent', async () => {
    await client.query('DROP TABLE rr8_conversion');
    const check = await verifySyntheticStore(DATABASE_URL);
    expect(check).toMatchObject({ ok: false });
    expect((check as { reason: string }).reason).toContain('no rr8_conversion table');
  });

  it('closes when the database cannot be reached (fail closed)', async () => {
    const check = await verifySyntheticStore('postgres://postgres:postgres@127.0.0.1:1/rr_test');
    expect(check).toMatchObject({ ok: false });
    expect((check as { reason: string }).reason).toContain('could not verify the synthetic store');
  });

  it('closes on an unusable connection string (fail closed)', async () => {
    const check = await verifySyntheticStore('not-a-postgres-url');
    expect(check).toMatchObject({ ok: false });
    expect((check as { reason: string }).reason).toContain('could not verify the synthetic store');
  });
});
