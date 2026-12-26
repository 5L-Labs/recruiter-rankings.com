import pg from 'pg';

// Why this module exists (the PR #91 modern-app CI failure): pg-pool's own
// Pool.end() resolves as soon as its clients have been *told* to end — it
// clears its client list synchronously and fires the pool's end callback
// before any socket has closed. A DROP DATABASE ... WITH (FORCE) issued right
// after `await pool.end()` can therefore SIGTERM a backend whose client socket
// is still mid-close. The backend sends FATAL 57P01 ("terminating connection
// due to administrator command") to that socket before closing it, pg re-emits
// the parsed error on the pool, and with no pool-level 'error' listener that
// emit is an uncaught exception: every test passes and the runner still exits
// 1 (GitHub run 51944042200, attributed to scripts/replay-moderation-log.test.ts).
//
// pg-pool emits 'remove' for each client from inside that client's end
// callback, which pg only runs once the socket has fully closed, so counting
// one 'remove' per client proves the disconnection: by the time endPoolFully
// resolves, the database's backends are gone and nothing a following DROP
// DATABASE ... WITH (FORCE) does can kill one or send a FATAL back.
//
// pg-pool's idle timer is the one other path that takes a client out of
// totalCount before its socket closes: when the timer fires pg-pool removes
// the idle client from the pool and only then starts closing it, so a drain
// whose teardown lands inside that window snapshots fewer clients than it
// must wait for — a snapshot of zero skips the wait entirely and a following
// FORCE drop kills the still-closing backend (auditor F1 on 4b39864:
// totalAtTeardown 0, one backend alive after the drain, FATAL 57P01 back).
// idleTimeoutMillis: 0 disables that timer (pg-pool guards it with a
// truthiness check), so every pool handed to endPoolFully must be created
// with it; the guard below refuses any pool that was not.
//
// Use it for pools tests create against scratch databases that a teardown
// then drops — never as a wrapper around the shared suite pool.

// End a test-created pool and resolve only once every client socket it held
// has fully closed. Call this instead of pool.end() wherever a DROP DATABASE
// (or any admin termination) follows the teardown.
export async function endPoolFully(pool: pg.Pool): Promise<void> {
  // The idle-timer guard (auditor F1): with idle removal enabled, pg-pool can
  // drop a client from totalCount and start closing it while its socket is
  // still open, so the snapshot below could miss it and the drain would
  // resolve while its backend was still alive. Creating the pool with
  // idleTimeoutMillis: 0 disables that removal, so require it here — the
  // refusal is loud at the call site instead of a rare CI flake.
  if (pool.options.idleTimeoutMillis !== 0) {
    throw new Error(
      `endPoolFully requires a pool created with idleTimeoutMillis: 0 — pg-pool's idle timer would otherwise remove (and start closing) a client before the drain snapshots totalCount (this pool has ${pool.options.idleTimeoutMillis})`,
    );
  }
  // Snapshot before ending: pg-pool drops clients from this count the moment
  // it tells them to end, and each of those then produces exactly one
  // 'remove' event when its socket actually closes. A client still checked
  // out also produces its 'remove': the ending pool reclaims it on release.
  const expected = pool.totalCount;
  if (expected === 0) {
    await pool.end();
    return;
  }
  const drained = new Promise<void>((resolve) => {
    let closed = 0;
    const onRemove = () => {
      closed += 1;
      if (closed >= expected) {
        pool.removeListener('remove', onRemove);
        resolve();
      }
    };
    pool.on('remove', onRemove);
  });
  await pool.end();
  await drained;
}
