// RR-28: name-generated illustrated avatars. Recruiter avatars are deterministic
// from the displayed name — a warm tint, a small rim decoration and the person's
// initials, so every listing looks like itself on every render and no photo ever
// enters the system. The initials drop common honorifics ("Gov. Jason Kihn" is
// JK, not GJ) because the decoration plus initials should read like a person,
// not a file prefix. Firms get a simple institution mark instead (see avatar.tsx).

export type AvatarLook = { tint: string; fg: string; mark: string; variant: number };

// Warm, low-saturation tints; the initials always print in the same deep warm
// ink, which clears 4.5:1 on every tint (the palette pairs are gate-checked in
// the RR-28 contrast script).
const TINTS = ['#f3ddce', '#eee4c8', '#e2e7d0', '#f5e2d2', '#e7e9d6', '#edd8c9'];
const MARKS = ['#b06034', '#8a7a45', '#8b6aa8', '#b08a3e', '#74804f', '#a5583a'];
const INITIALS_INK = '#463a28';
const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'miss', 'msgr', 'gov', 'prof', 'dr', 'sr', 'rev']);

// djb2: stable across processes and Node versions, unlike string hashing order.
function hash(name: string): number {
  let value = 5381;
  for (let i = 0; i < name.length; i++)
    value = ((value * 33) ^ name.charCodeAt(i)) >>> 0;
  return value;
}

export function initialsFor(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);
  const named = words.filter(word => !HONORIFICS.has(word.toLowerCase().replace(/\.$/, '')));
  const source = named.length ? named : words;
  const first = source[0]?.[0] ?? '';
  const last = source.length > 1 ? source[source.length - 1][0] : '';
  return (first + last).toUpperCase();
}

// Unsigned shifts only: hash() keeps the accumulator in [0, 2^32), and a signed
// shift converts it through int32 — names hashing above 2^31 would index the
// mark and variant tables negatively and render a firm avatar with no mark.
export function lookFor(name: string): AvatarLook {
  const value = hash(name.trim().toLowerCase());
  return {
    tint: TINTS[value % TINTS.length],
    fg: INITIALS_INK,
    mark: MARKS[(value >>> 4) % MARKS.length],
    variant: (value >>> 8) % 6,
  };
}
