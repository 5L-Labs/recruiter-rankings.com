import { clerkConfigured } from './clerk-keys';
import { PREVIEW_DEMO_AUTH_ENV, previewDemoAuthEnabled } from './preview-auth';

// Runs once when the Next server starts (not during `next build`, guarded by NEXT_PHASE).
// RR-7: this app accepts exactly one sign-in mode, and the guard is strict about it:
//   - production: real Clerk only — or, for a hosted synthetic preview (RR-23), the demo
//     personas behind the explicit preview switch RR20_PREVIEW_DEMO_AUTH plus the declared
//     preview origin. The switch defaults off, so a production deployment without it
//     refuses the demo path outright and requires the Clerk keys (fail closed).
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
  const previewSwitch = process.env[PREVIEW_DEMO_AUTH_ENV];
  if (previewSwitch !== undefined && previewSwitch !== 'enabled')
    throw new Error(`${PREVIEW_DEMO_AUTH_ENV} must be 'enabled' or unset`);

  if (demo && clerk)
    throw new Error('RR20_DEMO_AUTH and Clerk keys are both configured; pick exactly one sign-in mode');

  if (production) {
    if (demo) {
      // The hosted-preview path: demo personas in a production runtime are opt-in per
      // deployment, and only with the switch and the declared preview origin together.
      if (!previewDemoAuthEnabled())
        throw new Error('RR20_DEMO_AUTH=enabled in production needs the hosted-preview switch: set RR20_PREVIEW_DEMO_AUTH=enabled and RR20_PREVIEW_ORIGIN to the public preview origin');
      if (!process.env.RR20_DEMO_AUTH_SECRET)
        throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_AUTH_SECRET');
      if (!process.env.RR20_DEMO_MODERATOR_TOKEN)
        throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_MODERATOR_TOKEN (the owner moderation token)');
      if (!process.env.DATABASE_URL)
        throw new Error('Production requires DATABASE_URL');
      return;
    }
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
