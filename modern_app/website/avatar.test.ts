import { describe, expect, it } from 'vitest';
import { initialsFor, lookFor, type AvatarLook } from './avatar';

describe('RR-28 name-generated avatars on the RR-29 warm token palette', () => {
  it('derives initials from the person, dropping common honorifics', () => {
    expect(initialsFor('Gov. Jason Kihn')).toBe('JK');
    expect(initialsFor('Dr. Sally Ride')).toBe('SR');
    expect(initialsFor('Ms. Molly Ivins')).toBe('MI');
    // An honorific without a period still reads as an honorific.
    expect(initialsFor('Rev Al Sharpton')).toBe('AS');
    // A name that is only an honorific still yields the honorific's letter,
    // never an empty avatar.
    expect(initialsFor('Dr')).toBe('D');
    // Hyphenated first names take the first letter of each end word, not of each dash.
    expect(initialsFor('Jean-Luc Picard')).toBe('JP');
    expect(initialsFor('Cher')).toBe('C');
    expect(initialsFor('jean-luc picard')).toBe('JP');
  });

  it('survives empty and whitespace-only names', () => {
    expect(initialsFor('')).toBe('');
    expect(initialsFor('   ')).toBe('');
  });

  it('is deterministic and insensitive to case and surrounding space', () => {
    const canonical = lookFor('Ada Lovelace', 'recruiter');
    expect(lookFor('Ada Lovelace', 'recruiter')).toEqual(canonical);
    expect(lookFor('  ada lovelace  ', 'recruiter')).toEqual(canonical);
    expect(lookFor('ADA LOVELACE', 'recruiter')).toEqual(canonical);
    // The name still drives the rim: different people can carry different
    // variants (with only six rims a collision is legal — Ada Lovelace and
    // Grace Hopper share one — so this pair is chosen to differ). Both looks
    // carry the full token shape, which also proves every field is set.
    const other = lookFor('Katherine Johnson', 'recruiter');
    expect(other).toEqual({ tint: '#EEDEE7', fg: '#1F1B17', mark: '#421C3F', variant: other.variant });
    expect(other.variant).not.toBe(canonical.variant);
  });

  it('picks the surface by kind, not by the name', () => {
    // A recruiter literally named "Firm" still gets the recruiter look, and a
    // firm's name never changes its surface.
    expect(lookFor('Firm Handshake', 'recruiter').tint).toBe('#EEDEE7');
    expect(lookFor('Bogisich-Hackett', 'firm').tint).toBe('#F0E6E0');
    expect(lookFor('Bogisich-Hackett', 'firm')).toEqual({ tint: '#F0E6E0', fg: '#1F1B17', mark: '#421C3F', variant: lookFor('Bogisich-Hackett', 'firm').variant });
  });

  it('gives every name a full look — token tint and mark, and a non-negative variant', () => {
    // Real regression: "Bogisich-Hackett" hashed above 2^31, where the old
    // signed shift read the mark and variant tables at negative indexes, so the
    // firm card rendered a blank tile. The real firm names that failed are here.
    const names = ['Bogisich-Hackett', 'Brown Group', 'Becker Group', 'Goldner and Sons', 'Cronin Inc'];
    for (const name of names) {
      const look = lookFor(name, 'firm');
      expect(look.tint).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(look.mark).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(look.variant).toBeGreaterThanOrEqual(0);
      expect(look.variant).toBeLessThanOrEqual(5);
    }
  });

  it('spreads real-looking names across the rim variants', () => {
    const names = ['Ariane Bourgeois', 'Bao Nguyen', 'Carlota Ferreira', 'Dmitri Volkov', 'Emma Ashworth',
      'Farida Osman', 'Gunnar Lie', 'Hana Sato', 'Ines Marchetti', 'Jonas Bergström', 'Kira Petrova',
      'Liam OConnell', 'Mai Nakamura', 'Noor Haddad', 'Oscar Reyes', 'Priya Nair', 'Quentin Leroy',
      'Rosa Delgado', 'Sven Halvorsen', 'Tomasz Wójcik'];
    const looks = names.map(name => lookFor(name, 'recruiter'));
    // Six rim variants exist; with twenty people at least four must be in play,
    // so the directory never looks like one repeated card.
    expect(new Set(looks.map(look => look.variant)).size).toBeGreaterThanOrEqual(4);
  });

  it('keeps the initials ink at 4.5:1 contrast on both token tints', () => {
    // WCAG relative luminance; the avatar initials are normal-size text, so
    // they must clear the same 4.5:1 bar as body copy on every background tint.
    const luminance = (hex: string) => {
      const value = parseInt(hex.slice(1), 16);
      const channel = (shift: number) => {
        const c = ((value >> shift) & 0xff) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
    };
    const ratio = (a: string, b: string) => {
      const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y);
      return (hi + 0.05) / (lo + 0.05);
    };
    const looks: AvatarLook[] = [lookFor('Ariane Bourgeois', 'recruiter'), lookFor('Bogisich-Hackett', 'firm')];
    for (const look of looks)
      expect(ratio(look.fg, look.tint)).toBeGreaterThanOrEqual(4.5);
  });
});
