import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BANNERS, GENERIC_BANNER, bannerCode, bannerText } from './banners';

// RR-36: ?error= carries a code; pages render only registered text.
const ROOT = new URL('..', import.meta.url).pathname;
const sources = (dir: string): string[] => readdirSync(join(ROOT, dir)).flatMap(name => {
  const path = join(dir, name);
  if (statSync(join(ROOT, path)).isDirectory()) return name === 'node_modules' ? [] : sources(path);
  return /\.tsx?$/.test(name) && !name.endsWith('.test.ts') ? [path] : [];
});
const LITERAL = /(?:new UserError\(|back\(\w+, |bannerMessage\(error, )'((?:[^'\\]|\\.)*)'/g;

describe('error banners', () => {
  it('registers a code for every visitor-facing message literal in the source', () => {
    const missing: string[] = [];
    for (const file of [...sources('website'), ...sources('reviews'), ...sources('src/lib')]) {
      for (const match of readFileSync(join(ROOT, file), 'utf8').matchAll(LITERAL)) {
        const message = match[1].replace(/\\'/g, "'");
        if (bannerCode(message) === GENERIC_BANNER) missing.push(`${file}: ${message}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('round-trips a code to its fixed text and keeps codes URL-safe', () => {
    expect(bannerText(bannerCode('Sign in first'))).toBe('Sign in first');
    // Messages built through a variable, which the source scan cannot see (audit F2).
    for (const message of ['The message is too long (2000 characters at most)', 'That contact detail is too long (254 characters at most)'])
      expect(bannerText(bannerCode(message))).toBe(message);
    for (const code of Object.keys(BANNERS)) expect(code).toMatch(/^[a-z0-9-]+$/);
  });

  it('renders nothing for attacker-chosen text or prototype keys', () => {
    for (const forged of ['Your account is locked. Call +1 555 0100', 'Sign in first ', 'constructor', '__proto__', 'toString', '', undefined, ['sign-in-first']]) {
      expect(bannerText(forged), String(forged)).toBeUndefined();
    }
    expect(bannerCode('Your account is locked. Call +1 555 0100')).toBe(GENERIC_BANNER);
  });
});
