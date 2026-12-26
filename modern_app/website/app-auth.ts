import { cookies } from 'next/headers';
import { SESSION_COOKIE, authStatus, resolveSession, isOwnerModerator, type SessionUser } from './session';
import { resolveClerkSession, isClerkOwner, clerkAuth, registerClerkUser } from './clerk';
import { clerkConfigured, clerkPublishableKey } from './clerk-keys';

// The one seam every page and action uses to ask "who is here?". The two sign-in paths
// coexist (RR-10): the fake demo path — production only behind the RR-23 preview switch —
// and real Clerk, each with its own panel on the sign-in page. Fail-closed: with neither
// configured, everyone is signed out.

export type AppAuthStatus = {
  // The fake demo path is enabled (explicit setting plus secret, preview switch in production).
  demo: boolean;
  // Real Clerk keys are configured in this environment.
  clerk: boolean;
  signInAvailable: boolean;
  // Only when the Clerk keys are present, so the layout can mount ClerkProvider.
  publishableKey: string | null;
};

export function appAuthStatus(): AppAuthStatus {
  const demo = authStatus().enabled;
  const clerk = clerkConfigured();
  return {
    demo,
    clerk,
    signInAvailable: demo || clerk,
    publishableKey: clerk ? clerkPublishableKey() : null,
  };
}

export async function resolveAppSession(): Promise<SessionUser | null> {
  // A verified Clerk session outranks the fake demo cookie when both paths are live;
  // with no Clerk session (or no Clerk configuration) the demo cookie resolves as before.
  if (clerkConfigured()) {
    const user = await resolveClerkSession();
    if (user) return user;
  }
  return resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
}

// RR-22/RR-7: moderation is owner-only, and either path can authorize the owner: the
// seeded demo marker identity, or the one server-configured owner Clerk account.
export async function isAppOwnerModerator(user: SessionUser): Promise<boolean> {
  return (await isOwnerModerator(user)) || isClerkOwner(user);
}

export { clerkAuth, registerClerkUser };
