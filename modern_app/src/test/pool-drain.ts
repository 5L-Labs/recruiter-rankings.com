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
// Use it for pools tests create against scratch databases that a teardown
// then drops — never as a wrapper around the shared suite pool.

// End a test-created pool and resolve only once every client socket it held
// has fully closed. Call this instead of pool.end() wherever a DROP DATABASE
// (or any admin termination) follows the teardown.
export async function endPoolFully(pool: pg.Pool): Promise<void> {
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
