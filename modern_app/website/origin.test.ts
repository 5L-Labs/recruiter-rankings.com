import { describe, expect, it } from 'vitest';
import { clerkAllowedRedirectOrigins, clerkReturnPath, origin, safeNextPath } from './app/origin';

// The ?next= contract behind every post-sign-in redirect: the signin page's link, the
// sign-in actions' redirect() calls and Clerk's fallbackRedirectUrl. Each refused value
// below is one a browser can turn into a navigation to another origin, or one that is
// not a plain path at all.
describe('safeNextPath', () => {
  it('keeps same-site paths with their query and hash', () => {
    expect(safeNextPath('/')).toBe('/');
    expect(safeNextPath('/submit?kind=recruiter&key=766A8689')).toBe('/submit?kind=recruiter&key=766A8689');
    expect(safeNextPath('/firm/21?page=2#roster')).toBe('/firm/21?page=2#roster');
    expect(safeNextPath('/moderate/feedback')).toBe('/moderate/feedback');
  });

  it('refuses characters browsers strip or rewrite into a protocol-relative URL', () => {
    // A browser drops tab, LF and CR anywhere in a URL and reads a backslash as a
    // slash, so each of these lands on //evil.example after a naive prefix check.
    for (const evil of ['/\t/evil.example', '/\n/evil.example', '/\r/evil.example', '/\r\n/evil.example',
      '/\\evil.example', '/\\\\evil.example', '\\/evil.example', '/ /evil.example', '/\u0000/evil.example',
      '/\u007F/evil.example', '/\u000B/evil.example']) {
      expect(safeNextPath(evil), JSON.stringify(evil)).toBe('');
    }
  });

  it('refuses protocol-relative, absolute and script URLs', () => {
    for (const evil of ['//evil.example', '///evil.example', 'https://evil.example/x', 'http://evil.example',
      'javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,hi', 'evil.example', '  /submit  ', '']) {
      expect(safeNextPath(evil), JSON.stringify(evil)).toBe('');
    }
  });

  it('refuses percent-encoded control characters, backslashes and slashes that decode to "//"', () => {
    for (const evil of ['/%09/evil.example', '/%0A/evil.example', '/%0d/evil.example', '/%5Cevil.example',
      '/%5cevil.example', '/%2F/evil.example', '/%2f%2fevil.example', '/%00', '/%E0%A4%A']) {
      expect(safeNextPath(evil), JSON.stringify(evil)).toBe('');
    }
  });

  it('refuses dot segments that normalize into a protocol-relative path', () => {
    // new URL() collapses these to the pathname "//evil.example", which a Location
    // header would send off-site.
    for (const evil of ['/a/../..//evil.example', '/.//evil.example', '/x/..//evil.example']) {
      expect(safeNextPath(evil), JSON.stringify(evil)).toBe('');
    }
    // A harmless dot segment normalizes to a plain same-site path.
    expect(safeNextPath('/firm/../submit')).toBe('/submit');
  });

  it('treats anything that is not a string as no target', () => {
    expect(safeNextPath(null)).toBe('');
    expect(safeNextPath(undefined)).toBe('');
  });
});

// RR-36: Clerk always hands a new session back to /signin, where a first-time user
// gets the role step; the target rides along only when it is a safe same-site path.
describe('Clerk return path', () => {
  it('returns to /signin with the sanitized target, never straight to it', () => {
    expect(clerkReturnPath('/submit?kind=recruiter&key=766A8689')).toBe('/signin?next=%2Fsubmit%3Fkind%3Drecruiter%26key%3D766A8689');
    expect(clerkReturnPath('')).toBe('/signin');
    expect(clerkReturnPath('/\t/evil.example')).toBe('/signin');
    expect(clerkReturnPath('https://evil.example')).toBe('/signin');
  });

  it("limits Clerk's own redirect_url to this site's origin", () => {
    expect(clerkAllowedRedirectOrigins()).toEqual([origin]);
  });
});
