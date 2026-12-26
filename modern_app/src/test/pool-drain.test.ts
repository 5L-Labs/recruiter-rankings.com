// The contract of endPoolFully — the PR #91 modern-app CI fix — proven on
// disposable scratch databases, never rr_test itself, which the suite shares.
//
// The CI failure: pg-pool's Pool.end() resolves before its client sockets
// have closed, so the DROP DATABASE ... WITH (FORCE) that immediately followed
// it in the teardowns of scripts/replay-moderation-log.test.ts and
// src/test/db-guard.test.ts SIGTERMed a still-live backend. The backend's
// FATAL 57P01 reached the half-closed client, pg re-emitted it on the pool,
// and with no pool-level 'error' listener that emit was an uncaught
// exception: every test passed and the run still exited 1 (run 51944042200).
// These tests pin both halves: a mid-close client killed by a FORCE drop does
// surface that FATAL, and after endPoolFully resolves the database has no
// backend left for the drop to kill. The held-socket test below is the revert
// detector — a bare pool.end() resolves from the state it proves the drain
// waits in — and the refusal test pins the idleTimeoutMillis: 0 contract.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { guardAdminDdl } from './db-guard';
import { endPoolFully } from './pool-drain';

const testUrl = new URL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rr_test');
const adminUrl = new URL(testUrl);
adminUrl.pathname = '/postgres';
const urlFor = (name: string) => {
  const url = new URL(testUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

// Scratch databases carry the *_test suffix and this process's pid, matching
// the convention the other whole-database tests use. "unused" is never
// actually created: a pool that opened no client never needs its database.
const scratch = (label: string) => `rr_drain_${label}_${process.pid}_test`;
const scratchNames = [
  scratch('close'), scratch('unused'), scratch('kill'), scratch('held'), scratch('pin'), scratch('refused'),
];

let adminClient: pg.Client;

// How many backends a database still has — everything a following
// DROP DATABASE ... WITH (FORCE) would have to kill.
async function backendCount(name: string): Promise<number> {
  const result = await adminClient.query(
    'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1',
    [name],
  );
  return Number(result.rows[0].n);
}

async function dropScratch(name: string): Promise<void> {
  await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

// Resolve with the first pool-level error, or undefined after withinMs —
// the pool-level 'error' the CI run surfaced as an uncaught exception.
function firstPoolError(subject: pg.Pool, withinMs: number): Promise<Error | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      subject.removeListener('error', onError);
      resolve(undefined);
    }, withinMs);
    const onError = (err: Error) => {
      clearTimeout(timer);
      subject.removeListener('error', onError);
      resolve(err);
    };
    subject.on('error', onError);
  });
}

beforeAll(async () => {
  // This file administers whole databases too (the scratch databases below),
  // so it passes the same gate it relies on: the cluster is authorized through
  // the suite's marked test database before the first admin statement runs.
  await guardAdminDdl(testUrl.toString());
  adminClient = new pg.Client({ connectionString: adminUrl.toString() });
  await adminClient.connect();
});

afterAll(async () => {
  // adminClient exists only if beforeAll passed the gate, so a refusal
  // leaves the cluster untouched instead of throwing on the way out.
  if (adminClient) {
    for (const name of scratchNames) await dropScratch(name);
    await adminClient.end();
  }
});

describe('endPoolFully', () => {
  it('resolves only after every socket has closed, leaving no backend for a FORCE drop to kill', async () => {
    const name = scratch('close');
    await dropScratch(name);
    await adminClient.query(`CREATE DATABASE ${name}`);
    const scratchPool = new pg.Pool({ connectionString: urlFor(name), idleTimeoutMillis: 0 });
    // Use it the way the replay tests use restorePool: sequential queries
    // through one client, released back to idle each time.
    await scratchPool.query('SELECT 1');
    await scratchPool.query('SELECT 1');
    // The idle client keeps the backend alive — this is what a FORCE drop
    // issued right after a bare pool.end() could still kill.
    expect(await backendCount(name)).toBe(1);

    await endPoolFully(scratchPool);

    // The regression: at the instant the drained teardowns issue their
    // DROP DATABASE ... WITH (FORCE), there is nothing left to kill, so no
    // FATAL can come back on a socket pg-pool still considers closing.
    expect(await backendCount(name)).toBe(0);
    await dropScratch(name);
  }, 30_000);

  it('ends a pool that never opened a client without waiting on any socket', async () => {
    // pg-pool emits no 'remove' for a client it never created, so this must
    // resolve through the empty-pool path rather than hang.
    const unused = new pg.Pool({ connectionString: urlFor(scratch('unused')), idleTimeoutMillis: 0 });
    await endPoolFully(unused);
  });

  it('waits for a client that is still checked out when the pool starts ending', async () => {
    // The drain must count a checked-out client too: the ending pool
    // reclaims it on release, and only its socket's close lets the drain
    // resolve — so the FORCE drop below still finds nothing to kill.
    const name = scratch('held');
    await dropScratch(name);
    await adminClient.query(`CREATE DATABASE ${name}`);
    const heldPool = new pg.Pool({ connectionString: urlFor(name), idleTimeoutMillis: 0 });
    await heldPool.query('SELECT 1');
    const held = await heldPool.connect();

    const drained = endPoolFully(heldPool);
    // Still checked out: nothing can close yet.
    held.release();
    await drained;

    expect(await backendCount(name)).toBe(0);
    await dropScratch(name);
  }, 30_000);

  it('is what a bare pool.end() is not: a mid-close client killed by a FORCE drop reports the FATAL', async () => {
    // Pins the CI mechanism itself. The pool-level 'error' listener stands in
    // for "uncaught exception": with one attached the FATAL is observable,
    // and without one (the CI state, where no test attached one) the same
    // emit kills the whole runner.
    const name = scratch('kill');
    await dropScratch(name);
    await adminClient.query(`CREATE DATABASE ${name}`);
    const killPool = new pg.Pool({ connectionString: urlFor(name), idleTimeoutMillis: 0 });
    await killPool.query('SELECT 1');

    // Hold the client's outgoing writes (pg's Terminate message and the TCP
    // FIN), then release it back to idle — exactly the state the CI race left
    // to timing: pool.end() below resolves, the client is _ending, and its
    // backend is provably still alive when the FORCE drop kills it.
    const client = await killPool.connect();
    // The pool's client is a full pg.Client at runtime; @types/pg's
    // PoolClient interface just does not surface the underlying connection.
    const stream = (client as unknown as pg.Client).connection.stream;
    // Swallow the outgoing writes: the Terminate message and the TCP FIN never
    // reach the server, so the backend stays provably alive when the drop lands.
    stream.write = () => true;
    stream.end = () => stream; // Node types end() as returning this; pg ignores the value
    client.release();

    // Watch before the drop: the FATAL lands within a millisecond of it, so
    // the listener must be attached up front (this is exactly the listener
    // the CI run lacked — with it the error is observable, without it the
    // same emit is the uncaught exception that killed the runner).
    const errorPromise = firstPoolError(killPool, 10_000);

    await killPool.end(); // resolves before the socket closes — the bug
    await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);

    // The killed backend sends FATAL 57P01 to the half-closed client.
    const fatal = await errorPromise;
    expect(fatal, 'a mid-close client killed by a FORCE drop must report the FATAL').toBeDefined();
    if (!fatal) return;
    expect(fatal.message).toContain('terminating connection due to administrator command');
    expect((fatal as { code?: string }).code).toBe('57P01');
    // The drop won: the scratch database is gone and its backend with it.
    expect(await backendCount(name)).toBe(0);
    // The killed backend closed its side, but this client's patched stream
    // never ended, so the socket sits half-open in CLOSE_WAIT. Destroy it so
    // no handle outlives the test (auditor nit on 4b39864): the 'close' it
    // fires completes the pending client end, and its 'remove' lands on an
    // ended pool with no listener left to care.
    stream.destroy();
  }, 30_000);

  it('still waits mid-close — the state a revert to bare pool.end() resolves from', async () => {
    // The revert detector (auditor F2 on 4b39864): with endPoolFully replaced
    // by a bare `await pool.end()` all four tests above still pass, because
    // on loopback the socket close usually wins the race the drain exists to
    // remove. This one cannot: it holds a client's writes open, so the only
    // thing that can complete the teardown is the drain's 'remove' count —
    // which cannot fire while the socket is held. A bare pool.end() resolves
    // microseconds after the end; the drain must still be pending here.
    const name = scratch('pin');
    await dropScratch(name);
    await adminClient.query(`CREATE DATABASE ${name}`);
    const pinPool = new pg.Pool({ connectionString: urlFor(name), idleTimeoutMillis: 0 });
    const client = await pinPool.connect();
    await client.query('SELECT 1');
    const stream = (client as unknown as pg.Client).connection.stream;
    // Hold the outgoing writes — pg's Terminate message and the TCP FIN — but
    // save the real methods: unlike the kill test this one lets go again.
    const realWrite = stream.write.bind(stream);
    const realEnd = stream.end.bind(stream);
    stream.write = () => true;
    stream.end = () => stream; // Node types end() as returning this; pg ignores the value
    client.release();

    let resolved = false;
    const drain = endPoolFully(pinPool).then(() => {
      resolved = true;
    });
    try {
      await new Promise((wake) => setTimeout(wake, 500));
      // Provably mid-close: the drain cannot have completed, and the backend
      // is exactly the thing a following FORCE drop would kill.
      expect(resolved, 'a held-open socket must keep the drain pending').toBe(false);
      expect(await backendCount(name)).toBe(1);
    } finally {
      // Restore the stream even when an assertion above fails — that is the
      // regression case, and the failure should report one clean assertion,
      // not also leave the held socket for afterAll's FORCE drop to kill and
      // send an extra FATAL back (auditor nit on 6fc5ccd).
      stream.write = realWrite;
      stream.end = realEnd;
      realEnd();
    }
    // With the socket allowed to close, the last 'remove' completes the
    // drain and leaves no backend behind.
    await drain;
    expect(await backendCount(name)).toBe(0);
    await dropScratch(name);
  }, 30_000);

  it('refuses a pool whose idle timer can remove a client before the drain counts it', async () => {
    // The idle-timer contract (auditor F1 on 4b39864): pg-pool's idle timer
    // removes a client from totalCount and only then starts closing it, so a
    // pool with idle removal enabled can slip a mid-close client past the
    // drain's snapshot — a snapshot of zero skips the wait entirely. The
    // refusal turns that rare CI flake into a loud error at the call site.
    // This pool never connects; only its constructor defaults matter.
    const refused = new pg.Pool({ connectionString: urlFor(scratch('refused')) });
    await expect(endPoolFully(refused)).rejects.toThrow(/idleTimeoutMillis: 0/);
    // The refusal happens before anything is ended, so the pool is untouched.
    await refused.end();
  });
});
