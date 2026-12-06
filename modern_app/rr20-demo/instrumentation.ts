// Runs once when the Next server starts (not during `next build`, guarded by NEXT_PHASE).
// This app exists only for the synthetic RR-20 demo, so it takes the strictest reading of
// the guard: it refuses to start in production, and it refuses to start unless the fake
// sign-in path is explicitly enabled with its secret. It never runs without both.
export function register() {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  if (process.env.NODE_ENV === 'production')
    throw new Error('RR20 demo sign-in must never run in production; do not deploy this app');
  if (process.env.RR20_DEMO_AUTH !== 'enabled')
    throw new Error('RR20_DEMO_AUTH must be "enabled"; this synthetic app refuses to start without its demo setting');
  if (!process.env.RR20_DEMO_AUTH_SECRET)
    throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_AUTH_SECRET');
  if (!process.env.RR20_DEMO_MODERATOR_TOKEN)
    throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_MODERATOR_TOKEN (the owner moderation token)');
  if (!process.env.DATABASE_URL)
    throw new Error('RR20_DEMO_AUTH=enabled requires a disposable DATABASE_URL');
}
