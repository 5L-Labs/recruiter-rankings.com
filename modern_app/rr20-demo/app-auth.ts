import { cookies } from 'next/headers';
import { SESSION_COOKIE, authStatus, resolveSession, isOwnerModerator, type SessionUser } from './session';
import { authMode, resolveClerkSession, isClerkOwner, clerkAuth, registerClerkUser, type AuthMode } from './clerk';
import { clerkPublishableKey } from './clerk-keys';

// The one seam every page and action uses to ask "who is here?". Exactly one auth mode
// is active: the fake demo path (production only behind the RR-23 preview switch) or real
// Clerk. Fail-closed: with neither configured, everyone is signed out.

export type AppAuthStatus = {
  mode: AuthMode;
  signInAvailable: boolean;
  // Only in clerk mode, so the layout can mount ClerkProvider; null otherwise.
  publishableKey: string | null;
};

export function appAuthStatus(): AppAuthStatus {
  const mode = authMode();
  return {
    mode,
    signInAvailable: (mode === 'demo' && authStatus().enabled) || mode === 'clerk',
    publishableKey: mode === 'clerk' ? clerkPublishableKey() : null,
  };
}

export async function resolveAppSession(): Promise<SessionUser | null> {
  if (authMode() === 'demo') return resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (authMode() === 'clerk') return resolveClerkSession();
  return null;
}

// RR-22/RR-7: moderation is owner-only. Demo mode authorizes the seeded marker row;
// clerk mode authorizes the one server-configured owner Clerk account.
export async function isAppOwnerModerator(user: SessionUser): Promise<boolean> {
  return authMode() === 'demo' ? isOwnerModerator(user) : isClerkOwner(user);
}

export { authMode, clerkAuth, registerClerkUser };
