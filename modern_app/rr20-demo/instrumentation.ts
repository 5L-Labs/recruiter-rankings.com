import { clerkConfigured } from './clerk-keys';

// Runs once when the Next server starts (not during `next build`, guarded by NEXT_PHASE).
// RR-7: this app accepts exactly one sign-in mode, and the guard is strict about it:
//   - production: real Clerk only. The fake demo path is refused outright, and the
//     server refuses to start without the Clerk keys (fail closed).
//   - development: either the explicit fake-demo setting (with its secret and owner
//     token, as before) or real Clerk — but never both, because an ambiguous auth
//     configuration is exactly what the owner gate must not depend on.
// CLERK_OWNER_USER_ID is optional at startup: without it the app runs, public pages and
// sign-in work, and moderation stays unreachable (the owner gate denies everyone).
export function register() {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const production = process.env.NODE_ENV === 'production';
  const demo = process.env.RR20_DEMO_AUTH === 'enabled';
  const clerk = clerkConfigured();

  if (demo && clerk)
    throw new Error('RR20_DEMO_AUTH and Clerk keys are both configured; pick exactly one sign-in mode');

  if (production) {
    if (demo)
      throw new Error('RR20_DEMO_AUTH must never be enabled in production; production uses real Clerk sign-in');
    if (!clerk)
      throw new Error('Production requires real Clerk sign-in: set CLERK_PUBLISHABLE_KEY (or NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) and CLERK_SECRET_KEY');
    if (!process.env.DATABASE_URL)
      throw new Error('Production requires DATABASE_URL');
    if (!process.env.CLERK_OWNER_USER_ID)
      console.warn('CLERK_OWNER_USER_ID is not set: moderation stays closed until the owner Clerk user id is configured');
    return;
  }

  if (demo) {
    if (!process.env.RR20_DEMO_AUTH_SECRET)
      throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_AUTH_SECRET');
    if (!process.env.RR20_DEMO_MODERATOR_TOKEN)
      throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_MODERATOR_TOKEN (the owner moderation token)');
    if (!process.env.DATABASE_URL)
      throw new Error('RR20_DEMO_AUTH=enabled requires a disposable DATABASE_URL');
    return;
  }
  if (clerk) {
    if (!process.env.DATABASE_URL)
      throw new Error('Clerk sign-in requires DATABASE_URL');
    return;
  }
  throw new Error('This app refuses to start without a sign-in mode: enable RR20_DEMO_AUTH (demo) or configure the Clerk keys (real sign-in)');
}
