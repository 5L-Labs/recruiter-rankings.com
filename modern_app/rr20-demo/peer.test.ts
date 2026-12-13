import { afterEach, describe, expect, it, vi } from 'vitest';
import { PEER_TRUST_MODES, peerFromForwardedFor, peerFromHeaders, peerTrustMode, senderBucket, serverSenderSecret } from './peer';

// RR-23 unit tests for the anonymous sender identity: how a peer address is chosen
// from x-forwarded-for under each trust mode, and that the stored limiter bucket is a
// keyed hash — never the address itself — that changes when the secret is rotated.

describe('RR-23 peer extraction', () => {
  it('takes the first entry in direct mode and the last in proxy mode', () => {
    const chain = '198.51.100.7, 203.0.113.9';
    expect(peerFromForwardedFor(chain, 'direct')).toBe('198.51.100.7');
    expect(peerFromForwardedFor(chain, 'proxy')).toBe('203.0.113.9');
    expect(PEER_TRUST_MODES).toEqual(['direct', 'proxy']);
  });
  it('normalizes the common address shapes so one sender keeps one bucket', () => {
    expect(peerFromForwardedFor(' ::FFFF:198.51.100.7 ', 'direct')).toBe('198.51.100.7');
    expect(peerFromForwardedFor('[2001:DB8::5]', 'direct')).toBe('2001:db8::5');
    // A port suffix must not be another knob for rotating buckets.
    expect(peerFromForwardedFor('198.51.100.7:54321', 'direct')).toBe('198.51.100.7');
    expect(peerFromForwardedFor('198.51.100.7 , 203.0.113.9:99', 'proxy')).toBe('203.0.113.9');
  });

  it('returns an empty peer when the header is missing, empty or only separators', () => {
    for (const value of [null, undefined, '', '   ', ', ,']) {
      expect(peerFromForwardedFor(value, 'direct')).toBe('');
      expect(peerFromForwardedFor(value, 'proxy')).toBe('');
    }
  });
});

describe('RR-23 sender bucket key', () => {
  it('stores a keyed hash, never the address, in a fixed shape', () => {
    const peer = '198.51.100.7';
    const bucket = senderBucket(peer, 'test-secret');
    expect(bucket).toMatch(/^anon:[0-9a-f]{32}$/);
    expect(bucket).not.toContain(peer);
    expect(senderBucket('', 'test-secret')).toBe('anon:unknown');
  });

  it('is stable for the same peer and secret, distinct across peers', () => {
    const secret = 'test-secret';
    expect(senderBucket('198.51.100.7', secret)).toBe(senderBucket('198.51.100.7', secret));
    expect(senderBucket('198.51.100.7', secret)).not.toBe(senderBucket('203.0.113.9', secret));
    expect(new Set(['a.example', 'b.example', 'c.example'].map(peer => senderBucket(peer, secret))).size).toBe(3);
  });

  it('changes when the server secret is rotated, invalidating stored hashes', () => {
    expect(senderBucket('198.51.100.7', 'secret-one')).not.toBe(senderBucket('198.51.100.7', 'secret-two'));
  });

  it('separates the unresolvable fallback from every hashed sender', () => {
    expect(senderBucket('198.51.100.7', 'test-secret')).not.toBe('anon:unknown');
  });
});

describe('RR-23 header trust modes', () => {
  const originalTrust = process.env.RR20_PEER_TRUST;
  const headersFrom = (entries: Record<string, string>) => {
    const map = new Map(Object.entries(entries));
    return { get: (name: string) => map.get(name) ?? null };
  };
  afterEach(() => {
    if (originalTrust === undefined) delete process.env.RR20_PEER_TRUST;
    else process.env.RR20_PEER_TRUST = originalTrust;
  });

  it('direct mode reads x-forwarded-for only, never client-set edge headers', () => {
    process.env.RR20_PEER_TRUST = 'direct';
    expect(peerTrustMode()).toBe('direct');
    expect(peerFromHeaders(headersFrom({ 'x-forwarded-for': '198.51.100.7', 'cf-connecting-ip': '203.0.113.66' }))).toBe('198.51.100.7');
  });

  it('proxy mode prefers the edge-set client address over spoofable forwarded entries', () => {
    // On Render the edge appends to x-forwarded-for rather than replacing it, so both
    // shown entries are attacker-influenced; cf-connecting-ip is what Cloudflare set.
    process.env.RR20_PEER_TRUST = 'proxy';
    expect(peerTrustMode()).toBe('proxy');
    expect(peerFromHeaders(headersFrom({
      'cf-connecting-ip': '198.51.100.7',
      'x-forwarded-for': '203.0.113.99, 10.0.0.1',
    }))).toBe('198.51.100.7');
  });

  it('proxy mode falls back to the rightmost forwarded entry without an edge header', () => {
    process.env.RR20_PEER_TRUST = 'proxy';
    expect(peerFromHeaders(headersFrom({ 'x-forwarded-for': '203.0.113.99, 10.0.0.1' }))).toBe('10.0.0.1');
  });

  it('proxy mode ignores true-client-ip: a client can control that value', () => {
    // Cloudflare sets true-client-ip only on Enterprise plans and otherwise passes a
    // client-supplied value through; the live demo-portal edge forwarded a forged one
    // untouched. Trusting it would hand the client a per-sender bucket knob, so it is
    // not a trusted source in any mode.
    process.env.RR20_PEER_TRUST = 'proxy';
    expect(peerFromHeaders(headersFrom({ 'true-client-ip': '198.51.100.8' }))).toBe('');
    expect(peerFromHeaders(headersFrom({ 'true-client-ip': '198.51.100.8', 'x-forwarded-for': '203.0.113.99, 10.0.0.1' }))).toBe('10.0.0.1');
    // Direct mode never reads it either.
    process.env.RR20_PEER_TRUST = 'direct';
    expect(peerFromHeaders(headersFrom({ 'true-client-ip': '198.51.100.8' }))).toBe('');
  });

  it('yields the empty peer when nothing usable arrives, and ignores unknown modes', () => {
    for (const mode of ['direct', 'proxy'] as const) {
      process.env.RR20_PEER_TRUST = mode;
      expect(peerFromHeaders({ get: () => null })).toBe('');
    }
    process.env.RR20_PEER_TRUST = 'nonsense';
    expect(peerTrustMode()).toBe('direct');
  });
});

describe('RR-23 server sender secret', () => {
  const originalSecret = process.env.RR20_SENDER_KEY_SECRET;
  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalSecret === undefined) delete process.env.RR20_SENDER_KEY_SECRET;
    else process.env.RR20_SENDER_KEY_SECRET = originalSecret;
  });

  it('refuses anonymous limiter keys in production without a configured secret', () => {
    // A random per-process key would give every production instance its own bucket
    // space, multiplying each per-sender limit by the instance count. Production
    // must refuse anonymous intake instead of silently weakening the limit.
    delete process.env.RR20_SENDER_KEY_SECRET;
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => serverSenderSecret()).toThrow(/RR20_SENDER_KEY_SECRET must be set in production/);
  });

  it('serves the configured secret in production, whatever the memoized cache holds', () => {
    process.env.RR20_SENDER_KEY_SECRET = 'stable-demo-secret';
    vi.stubEnv('NODE_ENV', 'production');
    expect(serverSenderSecret()).toBe('stable-demo-secret');
  });
});
