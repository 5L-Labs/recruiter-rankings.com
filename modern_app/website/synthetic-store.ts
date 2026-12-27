import pg from 'pg';

// RR-33: the approved synthetic conversion marker. The provisioner records it
// (reviews/convert.sql, manifest in CONVERSION-MANIFEST.md) and the preview seed
// verifies the same row on every boot (seed/preview-seed.mjs) — this module
// reuses that contract for startup: the demo personas exist to walk the
// synthetic workflow, so a demo-enabled server refuses to start against any
// store that does not carry the marker.
export const APPROVED_SOURCE_SHA256 = '9d0a4efc315ef867f17d66197d9e6579afc85f2c443e0c587f055f7afd09231f';

export type SyntheticStoreCheck = { ok: true } | { ok: false; reason: string };

// Verify that the database at databaseUrl carries the approved synthetic
// conversion marker. Every failure mode closes the gate: no marker table, an
// empty marker table, a marker naming a different snapshot, or a database that
// cannot be reached at all. The caller turns a failed check into a startup
// refusal; nothing here writes, and nothing here is consulted when the demo
// personas are off (Clerk-only deployments keep their own store discipline).
export async function verifySyntheticStore(databaseUrl: string): Promise<SyntheticStoreCheck> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
  });
  try {
    await client.connect();
    const table = await client.query(`SELECT to_regclass('public.rr8_conversion') AS marker`);
    if (!table.rows[0]?.marker)
      return { ok: false, reason: 'the database carries no synthetic conversion marker (no rr8_conversion table)' };
    const marker = await client.query('SELECT source_sha256 FROM public.rr8_conversion');
    const source = marker.rows[0]?.source_sha256 as string | undefined;
    if (!source)
      return { ok: false, reason: 'the synthetic conversion marker is empty (rr8_conversion has no row)' };
    if (source !== APPROVED_SOURCE_SHA256)
      return { ok: false, reason: `the database holds a different conversion marker (${source}) than the approved synthetic dump` };
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `could not verify the synthetic store: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    await client.end().catch(() => {});
  }
}
