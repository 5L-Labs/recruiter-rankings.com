// RR-7: presence-only helpers for the real Clerk configuration. This module never
// returns or prints key values — only whether they are set — and it stays free of
// node-only imports so the proxy file can use it in any runtime.
export const PUBLISHABLE_KEY_ENVS = ['CLERK_PUBLISHABLE_KEY', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY'] as const;
export const SECRET_KEY_ENV = 'CLERK_SECRET_KEY';
// The single owner moderator (RR-22 semantics under real sign-in): a Clerk user id
// configured on the server. Role metadata, client values and demo tokens never grant it.
export const OWNER_USER_ID_ENV = 'CLERK_OWNER_USER_ID';

function firstEnv(names: readonly string[]): string | null {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

// The publishable key is not a secret (it ships to browsers); the action layer needs it
// to mount ClerkProvider, so the value itself is returned here — never logged.
export function clerkPublishableKey(): string | null {
  return firstEnv(PUBLISHABLE_KEY_ENVS);
}

export function clerkSecretConfigured(): boolean {
  return firstEnv([SECRET_KEY_ENV]) !== null;
}

// Real sign-in activates only with both keys; anything partial fails closed.
export function clerkConfigured(): boolean {
  return clerkPublishableKey() !== null && clerkSecretConfigured();
}

export function ownerClerkUserId(): string | null {
  return firstEnv([OWNER_USER_ID_ENV]);
}
