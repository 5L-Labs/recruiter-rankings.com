// Explicit configuration avoids trusting an arbitrary Host header for canonical URLs.
export const origin = (process.env.RR20_PREVIEW_ORIGIN ?? 'http://localhost:3000').replace(/\/$/, '');
export const canonical = (path: string) => `${origin}${path}`;

// A fixed placeholder origin for resolving a ?next= value. It never appears in output;
// a value that resolves to any other origin is not a same-site path.
const NEXT_BASE = 'https://next-path.invalid';
// Whitespace, ASCII control characters and backslashes. Browsers silently strip tab, LF
// and CR from URLs and read a backslash as a slash, so "/\t/evil.example" or
// "/\\evil.example" turn into a protocol-relative "//evil.example" after the check.
const UNSAFE_CHARS = /[\s\u0000-\u001F\u007F\\]/;

// A same-site redirect target only: a path on this site, returned as pathname, search
// and hash of the parsed URL, so protocol-relative URLs, absolute URLs to other origins,
// scripts and characters a browser rewrites can never ride a post-sign-in redirect
// (the signin page link, the sign-in actions' redirect() calls and Clerk's
// fallbackRedirectUrl all read this). The same checks run on the percent-decoded
// path, so an encoded tab or backslash cannot pass either, and on the normalized
// output, because dot segments can collapse "/a/../..//evil.example" into
// "//evil.example". Anything else reads as "no target".
export function safeNextPath(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || UNSAFE_CHARS.test(raw)) return '';
  let url: URL;
  try {
    url = new URL(raw, NEXT_BASE);
  } catch {
    return '';
  }
  if (url.origin !== NEXT_BASE) return '';
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return '';
  }
  if (url.pathname.startsWith('//') || decodedPath.startsWith('//') || UNSAFE_CHARS.test(decodedPath)) return '';
  return url.pathname + url.search + url.hash;
}
