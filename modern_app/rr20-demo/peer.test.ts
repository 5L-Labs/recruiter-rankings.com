import { afterEach, describe, expect, it } from 'vitest';
import { PEER_TRUST_MODES, peerFromForwardedFor, peerFromHeaders, peerTrustMode, senderBucket } from './peer';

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
    expect(peerFromHeaders(headersFrom({ 'true-client-ip': '198.51.100.8' }))).toBe('198.51.100.8');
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
