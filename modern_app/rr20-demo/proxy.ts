import { NextResponse } from 'next/server';
import { clerkMiddleware } from '@clerk/nextjs/server';
import { clerkConfigured, clerkPublishableKey } from './clerk-keys';

// RR-7: Clerk's auth() requires clerkMiddleware to run for every request. When real
// sign-in is not configured the proxy is a pure passthrough, so the fake-demo mode and
// the public pages behave exactly as before; with keys present the Clerk middleware
// validates sessions for the whole app. The publishable key is passed explicitly:
// Clerk's own middleware falls back to NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, which
// Next.js inlines at build time, so a build made without that env would otherwise
// throw on every request even with the key present at runtime (or, in dev, silently
// drop to Clerk's keyless signed-out bootstrap). The secret key stays with Clerk's
// own runtime env read: passing it as an option would switch Clerk to its
// dynamic-keys path, which requires CLERK_ENCRYPTION_KEY. Next 16 runs this in the nodejs
// runtime, where env reads are live.
const handler = clerkConfigured()
  ? clerkMiddleware({ publishableKey: clerkPublishableKey() ?? '' })
  : () => NextResponse.next();

export default handler;
export const config = { matcher: '/((?!_next|.*\\..*).*)' };
