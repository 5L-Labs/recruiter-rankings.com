// RR-23: no-traffic retention cleanup for the RR-9 private intake. The public form
// promises deletion after the retention window; until now the cutoff only ran when a
// submission or an owner queue read happened, so a quiet site kept stale private text
// alive. This command applies the same store function (the single purge
// implementation) with zero HTTP traffic, so it can run on a scheduler.
//
// Usage (from modern_app/): DATABASE_URL=<disposable database> npm run cleanup
//
// Production scheduling is deliberately NOT wired anywhere: the demo policy and the
// scheduler are owner decisions. On Render the same command would run as a cron job
// service with only DATABASE_URL set; see the RR-23 section in rr20-demo/README.md.

import { applyRetentionCutoff, RETENTION_DAYS } from '../rr20-demo/intake';
import pool from '../src/lib/db';

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set to the database to clean');

  // Counts and booleans only: this tool never prints private text.
  const purged = await applyRetentionCutoff();
  const stale = await pool.query(
    `SELECT count(*)::int AS count FROM rr9_private_requests
     WHERE purged_at IS NULL AND submitted_at < clock_timestamp() - make_interval(days => $1)`,
    [RETENTION_DAYS]
  );
  const pending = await pool.query(
    'SELECT count(*)::int AS count FROM rr9_private_requests WHERE status = \'pending\' AND purged_at IS NULL'
  );
  console.log(`retention window: ${RETENTION_DAYS} days`);
  console.log(`purged this run: ${purged}`);
  console.log(`stale private text remaining: ${stale.rows[0].count}`);
  console.log(`pending requests with private text: ${pending.rows[0].count}`);
}

main()
  .then(() => pool.end())
  .catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
