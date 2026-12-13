import { createHmac, randomBytes } from 'node:crypto';

// RR-23: anonymous intake is limited per sender, so one abusive sender can no longer
// exhaust the intake for every other visitor. The sender identity used for the bucket
// is a keyed hash of the peer address, never the address itself: raw addresses are
// never stored, logged or compared anywhere, and the hash lives only in the limiter
// table where it is deleted with its 24-hour window. A separate global anonymous cap
// keeps total intake bounded even against a sender who rotates addresses. Both caps
// are honest about what they cannot do: when the global ceiling is full, every
// anonymous sender is refused for the window, and in direct mode the peer is derived
// from a header the client can control (README, "Peer trust modes").

export const PEER_TRUST_MODES = ['direct', 'proxy'] as const;
export type PeerTrustMode = (typeof PEER_TRUST_MODES)[number];

// How much of the HMAC digest to keep: 128 bits is far beyond any collision or
// brute-force concern for a demo-scale rate limiter while keeping the stored value short.
const KEY_BITS = 128;
const KEY_HEX = KEY_BITS / 4;
const UNRESOLVED_PEER = '';

// Trust model for the peer address, set with RR20_PEER_TRUST. The runtime decides which
// forwarded value is trustworthy:
// - 'direct' (default): the app listens for direct connections, as in the disposable
//   demo. Next.js fills x-forwarded-for from the socket address itself when the client
//   sends no such header (verified in next/dist/server/base-server.js), so a header is
//   present either way and the leftmost entry is the only candidate. Limitation, stated
//   plainly: a client that sends its own header controls that entry, so a sender who
//   forges a fresh address per request gets a fresh per-sender bucket each time and can
//   fill the global anonymous ceiling (200 per 24h), after which every anonymous sender
//   is refused for the window. Direct mode is for the disposable demo only; production
//   must run behind a trusted edge in proxy mode. An edge that strips client headers,
//   like the demo portal, removes the forgery knob but then shares one bucket across
//   all visitors (no address survives to separate them).
// - 'proxy': the app sits behind a trusted edge that the client cannot bypass. On
//   Render (the production runtime), that edge is Cloudflare plus Render's load
//   balancer, and the edge APPENDS to any client-supplied x-forwarded-for instead of
//   replacing it, so the leftmost entry stays client-controlled and even the rightmost
//   entry is a proxy hop, not the client. Cloudflare sets cf-connecting-ip to the true
//   client address on every origin request and the client cannot make the origin see
//   a chosen value there, so that header is preferred; the rightmost x-forwarded-for
//   entry is only a fallback for other single-trusted-proxy runtimes and is exactly as
//   trustworthy as the edge. true-client-ip is deliberately NOT trusted: Cloudflare
//   sets it only on Enterprise plans and otherwise passes a client-supplied value
//   through to the origin (verified live: the demo portal edge forwards a forged
//   true-client-ip untouched), so trusting it would hand the client a bucket knob.
export function peerTrustMode(): PeerTrustMode {
  const mode = process.env.RR20_PEER_TRUST ?? 'direct';
  return (PEER_TRUST_MODES as readonly string[]).includes(mode) ? (mode as PeerTrustMode) : 'direct';
}

// Extracts the normalized peer address string from forwarded request headers. Returns
// '' when no usable entry exists; the limiter then falls back to one shared bucket,
// which the global cap still bounds.
export function peerFromForwardedFor(value: string | null | undefined, mode: PeerTrustMode): string {
  if (typeof value !== 'string' || !value.trim()) return UNRESOLVED_PEER;
  const entries = value.split(',').map(entry => entry.trim()).filter(Boolean);
  if (!entries.length) return UNRESOLVED_PEER;
  return normalizePeer(mode === 'proxy' ? entries[entries.length - 1] : entries[0]);
}

export function peerFromHeaders(requestHeaders: { get(name: string): string | null }): string {
  if (peerTrustMode() === 'proxy') {
    const edgeClient = requestHeaders.get('cf-connecting-ip');
    if (edgeClient && edgeClient.trim()) return normalizePeer(edgeClient);
  }
  return peerFromForwardedFor(requestHeaders.get('x-forwarded-for'), peerTrustMode());
}

function normalizePeer(entry: string): string {
  let peer = entry.toLowerCase();
  // Some proxies emit bracketed IPv6 or IPv4-mapped forms; normalize the common shapes
  // so the same sender does not get several buckets, and strip an optional port that
  // would otherwise be another free knob for rotating buckets.
  peer = peer.replace(/^\[(.*)\]$/, '$1');
  peer = peer.replace(/^::ffff:/, '');
  peer = peer.replace(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/, '$1');
  return peer;
}

// The HMAC key. From RR20_SENDER_KEY_SECRET when set, so a stable secret (and rotating
// it) works across restarts and deployments; otherwise a random per-process value, so
// hashes from different processes cannot be linked. Never logged or exposed.
// Production refuses to run without the configured secret: a per-process random key
// would give every instance its own bucket space, multiplying every per-sender limit
// by the instance count — a silent weakening the owner must not discover in an
// incident. The refusal fires when an anonymous submission needs a bucket (never for
// signed-in intake); the action layer maps it to a generic public banner and logs the
// specific cause server-side, so a visitor learns nothing about the configuration.
// The error itself carries the operator-facing message, which names the env var.
export class MissingSenderSecretError extends Error {
  constructor() {
    super('RR20_SENDER_KEY_SECRET must be set in production so anonymous rate buckets are stable across instances');
    this.name = 'MissingSenderSecretError';
  }
}

let cachedSecret: string | null = null;
export function serverSenderSecret(): string {
  const configured = process.env.RR20_SENDER_KEY_SECRET;
  if (!configured && process.env.NODE_ENV === 'production') {
    throw new MissingSenderSecretError();
  }
  cachedSecret ??= configured || randomBytes(32).toString('hex');
  return cachedSecret;
}

// The per-sender limiter bucket for an anonymous peer: HMAC-SHA256(keyed by the server
// secret, over the peer) truncated to 128 bits. An observer with database read access
// sees only unlinkable hashes; rotating the secret invalidates every stored hash.
export function senderBucket(peer: string, secret = serverSenderSecret()): string {
  if (!peer) return 'anon:unknown';
  return 'anon:' + createHmac('sha256', secret).update(peer, 'utf8').digest('hex').slice(0, KEY_HEX);
}
