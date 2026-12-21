// RR-28 introduced name-generated illustrated avatars; RR-29 settles their
// palette on the warm editorial tokens so every card shares one system:
// recruiters are a circle on the surface-variant cream, firms a rounded square
// on the high cream, both carrying the deep fig-plum mark and warm ink initials.
// The displayed name still picks the rim decoration variant, so two people never
// look identical while no avatar ever breaks the palette. No photo enters the
// system; the initials drop common honorifics ("Gov. Jason Kihn" is JK, not GJ).

export type AvatarLook = { tint: string; fg: string; mark: string; variant: number };
export type AvatarKind = 'recruiter' | 'firm';

// The kind, not the name, picks the surface — a person can be named "Firm" and
// still get the recruiter look. Both pairs clear 4.5:1 (gate-checked in
// avatar.test.ts): ink initials on the cream tints, plum marks for decoration.
const LOOKS: Record<AvatarKind, Omit<AvatarLook, 'variant'>> = {
  recruiter: { tint: '#EEDEE7', fg: '#1F1B17', mark: '#421C3F' }, // surface variant
  firm: { tint: '#F0E6E0', fg: '#1F1B17', mark: '#421C3F' },      // surface container high
};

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
// shift converts it through int32 — names hashing above 2^31 would read the
// variant table at a negative index and render a firm avatar with no rim.
export function lookFor(name: string, kind: AvatarKind): AvatarLook {
  const value = hash(name.trim().toLowerCase());
  return { ...LOOKS[kind], variant: (value >>> 8) % 6 };
}
