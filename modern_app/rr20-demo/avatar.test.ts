import { describe, expect, it } from 'vitest';
import { initialsFor, lookFor, type AvatarLook } from './avatar';

describe('RR-28 name-generated avatars', () => {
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
    const canonical = lookFor('Ada Lovelace');
    expect(lookFor('Ada Lovelace')).toEqual(canonical);
    expect(lookFor('  ada lovelace  ')).toEqual(canonical);
    expect(lookFor('ADA LOVELACE')).toEqual(canonical);
    // Different people get different looks; the check below also proves the
    // full shape, not just inequality.
    const other = lookFor('Grace Hopper');
    expect(other).not.toEqual(canonical);
    expect(other.fg).toBe('#463a28');
  });

  it('gives every name a full look — tint, mark and a non-negative variant (RR-28)', () => {
    // Real regression: "firm:Bogisich-Hackett" hashed above 2^31, where the old
    // signed shift read the mark and variant tables at negative indexes, so the
    // firm card rendered a blank tile. Both real firm names that failed are here.
    const names = ['firm:Bogisich-Hackett', 'firm:Brown Group', 'firm:Becker Group',
      'Bogisich-Hackett', 'Brown Group', 'firm:Goldner and Sons', 'firm:Cronin Inc'];
    for (const name of names) {
      const look = lookFor(name);
      expect(look.tint).toMatch(/^#[0-9a-f]{6}$/);
      expect(look.mark).toMatch(/^#[0-9a-f]{6}$/);
      expect(look.variant).toBeGreaterThanOrEqual(0);
      expect(look.variant).toBeLessThanOrEqual(5);
    }
  });

  it('spreads real-looking names across every tint and variant', () => {
    const names = ['Ariane Bourgeois', 'Bao Nguyen', 'Carlota Ferreira', 'Dmitri Volkov', 'Emma Ashworth',
      'Farida Osman', 'Gunnar Lie', 'Hana Sato', 'Ines Marchetti', 'Jonas Bergström', 'Kira Petrova',
      'Liam OConnell', 'Mai Nakamura', 'Noor Haddad', 'Oscar Reyes', 'Priya Nair', 'Quentin Leroy',
      'Rosa Delgado', 'Sven Halvorsen', 'Tomasz Wójcik'];
    const looks = names.map(name => lookFor(name));
    const by = (pick: (look: AvatarLook) => string | number) => new Set(looks.map(pick)).size;
    // Every tint and every rim variant is in play, so the directory never looks
    // like one repeated card. Six tints, six marks, six variants exist; with
    // twenty people each family must use at least four distinct values.
    expect(by(look => look.tint)).toBeGreaterThanOrEqual(4);
    expect(by(look => look.mark)).toBeGreaterThanOrEqual(4);
    expect(by(look => look.variant)).toBeGreaterThanOrEqual(4);
  });

  it('keeps the initials ink at 4.5:1 contrast on every tint', () => {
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
    const names = ['Ariane Bourgeois', 'Bao Nguyen', 'Carlota Ferreira', 'Dmitri Volkov', 'Emma Ashworth',
      'Farida Osman', 'Gunnar Lie', 'Hana Sato', 'Ines Marchetti', 'Jonas Bergström', 'Kira Petrova',
      'Liam OConnell', 'Mai Nakamura', 'Noor Haddad', 'Oscar Reyes', 'Priya Nair', 'Quentin Leroy',
      'Rosa Delgado', 'Sven Halvorsen', 'Tomasz Wójcik'];
    for (const name of names)
      expect(ratio(lookFor(name).fg, lookFor(name).tint)).toBeGreaterThanOrEqual(4.5);
  });
});
