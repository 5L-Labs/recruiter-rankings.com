// Explicit configuration avoids trusting an arbitrary Host header for canonical URLs.
export const origin = (process.env.RR20_PREVIEW_ORIGIN ?? 'http://localhost:3000').replace(/\/$/, '');
export const canonical = (path: string) => `${origin}${path}`;

// A same-site redirect target only: the value must start with a single slash, so
// protocol-relative URLs, absolute URLs to other origins and backslash tricks can
// never ride a post-sign-in redirect. Anything else reads as "no target".
export function safeNextPath(raw: string | null | undefined): string {
  const value = typeof raw === 'string' ? raw : '';
  return value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : '';
}
