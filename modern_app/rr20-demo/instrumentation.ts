import { clerkConfigured } from './clerk-keys';
import { PREVIEW_DEMO_AUTH_ENV, previewDemoAuthEnabled } from './preview-auth';

// Runs once when the Next server starts (not during `next build`, guarded by NEXT_PHASE).
// RR-10: the two sign-in paths coexist — real Clerk and, for a hosted synthetic preview
// (RR-23), the demo personas behind the explicit preview switch. The guard stays strict:
//   - production: the demo path requires RR20_PREVIEW_DEMO_AUTH plus the declared preview
//     origin (the switch defaults off, so an ordinary production deployment refuses the
//     demo path outright); Clerk needs its keys. At least one path must be configured.
//   - development: either path or both; neither is a misconfiguration the app refuses.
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

  if (!demo && !clerk)
    throw new Error('This app refuses to start without a sign-in mode: enable RR20_DEMO_AUTH (demo) or configure the Clerk keys (real sign-in)');

  if (demo) {
    if (production && !previewDemoAuthEnabled())
      throw new Error('RR20_DEMO_AUTH=enabled in production needs the hosted-preview switch: set RR20_PREVIEW_DEMO_AUTH=enabled and RR20_PREVIEW_ORIGIN to the public preview origin');
    if (!process.env.RR20_DEMO_AUTH_SECRET)
      throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_AUTH_SECRET');
    if (!process.env.RR20_DEMO_MODERATOR_TOKEN)
      throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_MODERATOR_TOKEN (the owner moderation token)');
  }
  if (!process.env.DATABASE_URL)
    throw new Error(production ? 'Production requires DATABASE_URL' : 'A sign-in mode requires a disposable DATABASE_URL');
  if (production && clerk && !process.env.CLERK_OWNER_USER_ID)
    console.warn('CLERK_OWNER_USER_ID is not set: moderation stays closed until the owner Clerk user id is configured');
}
