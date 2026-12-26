// RR-31: the deterministic fixture's boot-time apply step, shared by the two seed
// scripts. preview-seed.mjs runs it at every service start — after a fresh snapshot
// load and on an already-seeded database alike — and preview-reseed.mjs runs it right
// after restoring the snapshot.
//
// The step is skip-aware, deliberately: a database the fixture cannot take yet must
// not brick the boot. That is every fresh snapshot load — the committed snapshot
// predates migrations 0002-0007, so it is below the migration head (no 0005
// profile_claims.identity_provider, timeline_management rows 0007 renames, a
// rr_schema_migrations ledger that exists without 0007 recorded) — and
// every database holding a walkthrough's own Nick Fang listing (a sign-up can
// create one, and user data must never block a boot). Both skip with a log naming
// the operator step, and the fixture applies itself on the next boot once it has
// run. Everything else still fails closed: a database the supplement refuses for
// any other reason (missing base tables, no moderator, a mid-flight collision)
// fails the whole boot, so a half-provisioned preview can never come up looking
// healthy.
//
// The pg_dump snapshot ends with set_config('search_path', '', false) — session
// wide, on this very client — so the first thing this step does is restore the
// search path: the supplement's names are unqualified, and without this they
// would not resolve right after a snapshot load. Every query this file makes
// itself is schema-qualified as belt and braces.
import { readFile } from 'node:fs/promises';

export async function ensureRr31Fixture(client) {
  await client.query('SET search_path TO public');
  const present = await client.query(
    `SELECT count(*)::int AS n FROM public.users
     WHERE email_hmac LIKE 'rr31-supplement-%' OR email_hmac LIKE 'rr31-owner-%'`);
  if (present.rows[0].n > 0) {
    console.log('rr31-fixture: the deterministic fixture is already present; nothing to do');
    return false;
  }
  // A missing store is not this step's to reason about: fall through to the
  // supplement, whose base-tables precheck refuses it with a clear message.
  const shape = await client.query(`SELECT
    to_regclass('public.rr8_metrics') IS NOT NULL AS metrics,
    to_regclass('public.recruiters') IS NOT NULL AS recruiters,
    to_regclass('public.rr_schema_migrations') IS NOT NULL AS ledger`);
  if (shape.rows[0].metrics && shape.rows[0].recruiters) {
    // The head gate. The fixture writes profile_claims.identity_provider (0005's
    // column) and expectation_management rows (0007's dimension name), so a store
    // below head cannot take it — worse, 0007 would later refuse the very rows the
    // fixture wrote. Skip, and let the runbook's migrate bring the store to head;
    // the next boot applies the fixture by itself.
    const head = await client.query(`SELECT
      EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'profile_claims' AND column_name = 'identity_provider') AS identity_provider,
      NOT EXISTS (SELECT 1 FROM public.rr8_metrics WHERE dimension = 'timeline_management') AS expectation_management`);
    const behind = [];
    if (!head.rows[0].identity_provider) behind.push('profile_claims.identity_provider is missing (migration 0005)');
    if (!head.rows[0].expectation_management) behind.push('rr8_metrics still holds timeline_management rows (migration 0007)');
    // The two data checks cannot prove 0007 ran: a store paused at ledger 0006
    // with its timeline rows deleted passes both, takes the fixture, and then
    // bricks the migrate the runbook prescribes — 0007 would refuse the rows
    // the fixture wrote. Wherever the migrate's own ledger exists it must agree
    // that 0007 ran; a store with no ledger table at all (a fresh snapshot
    // before its first migrate, the test database) keeps the data checks as its
    // only witnesses.
    if (shape.rows[0].ledger) {
      const ledger = await client.query(`SELECT EXISTS (SELECT 1 FROM public.rr_schema_migrations
        WHERE name = '0007-rr26-expectation-management.sql') AS at_head`);
      if (!ledger.rows[0].at_head) {
        behind.push('rr_schema_migrations does not record 0007-rr26-expectation-management.sql (migration 0007)');
      }
    }
    if (behind.length > 0) {
      console.log(`rr31-fixture: the store is below the migration head (${behind.join('; ')}); run scripts/migrate.mjs per docs/BACKUP-RESTORE.md §1 and the fixture applies itself on the next boot`);
      return false;
    }
    // A walkthrough can register its own Nick Fang through the public form; the
    // supplement would refuse that, but user data must never brick the boot.
    const clash = await client.query(
      `SELECT count(*)::int AS n FROM public.recruiters WHERE lower(name) = 'nick fang'`);
    if (clash.rows[0].n > 0) {
      console.log(`rr31-fixture: a recruiter named Nick Fang already exists outside the fixture (a sign-up can create one); skipping so user data cannot brick the boot — preview-reseed.mjs restores the committed roster if this is unexpected`);
      return false;
    }
  }
  const sql = await readFile(new URL('./rr31-fixture-supplement.sql', import.meta.url), 'utf8');
  // One transaction: the supplement's temp tables are ON COMMIT DROP, so it must
  // run inside an explicit BEGIN/COMMIT on this one connection.
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  const counts = await client.query(`SELECT
    (SELECT count(*)::int FROM public.users WHERE email_hmac LIKE 'rr31-%') AS personas,
    (SELECT count(*)::int FROM public.rr8_reviews rv
      JOIN public.rr8_slots s ON s.id = rv.slot_id
      WHERE s.contributor_id IN (SELECT id FROM public.users WHERE email_hmac LIKE 'rr31-%')) AS reviews`);
  const row = counts.rows[0];
  console.log(`rr31-fixture: applied the deterministic fixture (${row.personas} fixture personas, ${row.reviews} reviews)`);
  return true;
}
