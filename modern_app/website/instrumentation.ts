import { clerkConfigured } from './clerk-keys';
import { INTAKE_LIMIT_MODES, INTAKE_LIMIT_MODE_ENV } from './intake-limit-mode';
import { PREVIEW_DEMO_AUTH_ENV, previewDemoAuthEnabled } from './preview-auth';

// RR-36: the owner token is the only key to moderation on the demo path.
export const OWNER_TOKEN_MIN_LENGTH = 24;
const PEER_TRUST_VALUES = ['direct', 'proxy'];

// Runs once when the Next server starts (not during `next build`, guarded by NEXT_PHASE).
// RR-10: the two sign-in paths coexist — real Clerk and, for a hosted synthetic preview
// (RR-23), the demo personas behind the explicit preview switch. The guard stays strict:
//   - production: the demo path requires RR20_PREVIEW_DEMO_AUTH plus the declared preview
//     origin (the switch defaults off, so an ordinary production deployment refuses the
//     demo path outright); Clerk needs its keys. At least one path must be configured.
//   - development: either path or both; neither is a misconfiguration the app refuses.
// CLERK_OWNER_USER_ID is optional at startup: without it the app runs, public pages and
// sign-in work, and moderation stays unreachable (the owner gate denies everyone).
// RR-23 also starts the in-app retention cleanup here, after every configuration check
// has passed (below): the web service itself runs the no-traffic purge on a throttle,
// because external schedulers and Render cron jobs are ruled out.
// RR-33: with the demo personas enabled, the connected store is verified before anything
// else starts — cleanup included — against the approved synthetic conversion marker (the
// same contract the preview seed verifies on every boot). A store without the marker, with
// a foreign marker, or unreachable fails startup closed (the Node server refuses to boot);
// Clerk-only operation is exempt and never consults the marker.
export async function register() {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const production = process.env.NODE_ENV === 'production';
  const demo = process.env.RR20_DEMO_AUTH === 'enabled';
  const clerk = clerkConfigured();
  const previewSwitch = process.env[PREVIEW_DEMO_AUTH_ENV];
  if (previewSwitch !== undefined && previewSwitch !== 'enabled')
    throw new Error(`${PREVIEW_DEMO_AUTH_ENV} must be 'enabled' or unset`);
  const limitMode = process.env[INTAKE_LIMIT_MODE_ENV];
  if (limitMode !== undefined && limitMode !== '' && !(INTAKE_LIMIT_MODES as readonly string[]).includes(limitMode))
    throw new Error(`${INTAKE_LIMIT_MODE_ENV} must be 'pre-launch' or 'launch' (or unset)`);

  // RR-36: the peer trust mode decides which header keys every rate bucket. An unset
  // value used to fall back to 'direct' silently, which behind a proxy hands each
  // client a forgeable bucket; production must say which it is, and a typo never
  // passes anywhere.
  const peerTrust = process.env.RR20_PEER_TRUST;
  if (peerTrust !== undefined && !PEER_TRUST_VALUES.includes(peerTrust))
    throw new Error("RR20_PEER_TRUST must be 'direct' or 'proxy'");
  if (production && peerTrust === undefined)
    throw new Error("Production requires RR20_PEER_TRUST: 'proxy' behind a trusted edge, 'direct' only for a directly exposed server");

  if (!demo && !clerk)
    throw new Error('This app refuses to start without a sign-in mode: enable RR20_DEMO_AUTH (demo) or configure the Clerk keys (real sign-in)');

  if (demo) {
    if (production && !previewDemoAuthEnabled())
      throw new Error('RR20_DEMO_AUTH=enabled in production needs the hosted-preview switch: set RR20_PREVIEW_DEMO_AUTH=enabled and RR20_PREVIEW_ORIGIN to the public preview origin');
    if (!process.env.RR20_DEMO_AUTH_SECRET)
      throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_AUTH_SECRET');
    if (!process.env.RR20_DEMO_MODERATOR_TOKEN)
      throw new Error('RR20_DEMO_AUTH=enabled requires RR20_DEMO_MODERATOR_TOKEN (the owner moderation token)');
    if (production && process.env.RR20_DEMO_MODERATOR_TOKEN.length < OWNER_TOKEN_MIN_LENGTH)
      throw new Error(`RR20_DEMO_MODERATOR_TOKEN must be at least ${OWNER_TOKEN_MIN_LENGTH} characters in production`);
    // RR-36: demo sign-up and anonymous intake key their buckets with this secret, and
    // without it every sign-up fails at runtime; refuse at boot instead.
    if (production && !process.env.RR20_SENDER_KEY_SECRET)
      throw new Error('RR20_DEMO_AUTH=enabled in production requires RR20_SENDER_KEY_SECRET (the sender bucket key)');
  }
  if (!process.env.DATABASE_URL)
    throw new Error(production ? 'Production requires DATABASE_URL' : 'A sign-in mode requires a disposable DATABASE_URL');
  if (production && clerk && !process.env.CLERK_OWNER_USER_ID)
    console.warn('CLERK_OWNER_USER_ID is not set: moderation stays closed until the owner Clerk user id is configured');

  // RR-33: the demo personas walk the synthetic workflow, so demo-enabled startup
  // verifies the connected store before the first cleanup run or any write path
  // can start. Fail closed on a missing, foreign or unreachable marker (the same
  // contract seed/preview-seed.mjs verifies on every boot); Clerk-only operation
  // never reaches this check. Like the cleanup import below, the store check is
  // dynamic and behind the runtime define, because synthetic-store pulls in 'pg',
  // which the Edge runtime cannot load (NEXT_RUNTIME is a build-time define, so
  // the Edge bundle drops this branch and its import entirely).
  if (demo && process.env.NEXT_RUNTIME === 'nodejs') {
    const { verifySyntheticStore } = await import('./synthetic-store');
    const store = await verifySyntheticStore(process.env.DATABASE_URL);
    if (!store.ok)
      throw new Error(`RR20_DEMO_AUTH=enabled requires the approved synthetic store: ${store.reason}`);
  }

  // RR-23: start the in-app throttled retention cleanup once every configuration check
  // has passed, so a misconfigured deployment never even starts a timer. Under Vitest,
  // register() is exercised directly by startup tests against the shared disposable test
  // database; the real server never runs there, and a stray boot-time purge racing the
  // tests' own backdated fixtures would be test pollution, not coverage.
  // The import is dynamic and guarded by NEXT_RUNTIME — Next compiles this file for the
  // Edge runtime as well (proxy.ts runs there), and cleanup-scheduler pulls in 'pg',
  // which the Edge runtime cannot load; NEXT_RUNTIME is a build-time define, so the Edge
  // bundle drops this branch (and its import) entirely.
  if (!process.env.VITEST && process.env.NEXT_RUNTIME === 'nodejs') {
    const { startRetentionCleanup } = await import('./cleanup-scheduler');
    startRetentionCleanup();
  }
}
