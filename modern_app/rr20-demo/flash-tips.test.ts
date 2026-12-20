import { describe, expect, it } from 'vitest';
import { TIPS, loadTips, pickTip, tipsForRole, type Tip } from './flash-tips';

// RR-27: Flash Tips come from one plain file (rr20-demo/flash-tips.json) a
// non-developer can edit. The loader runs at import time, so these prove a
// malformed file fails the build rather than rendering a broken page.
describe('RR-27 flash tips', () => {
  it('loads the committed tips file with valid audiences and real content', () => {
    expect(TIPS.length).toBeGreaterThanOrEqual(8);
    expect(TIPS.every(tip => ['candidate', 'recruiter', 'both'].includes(tip.audience))).toBe(true);
    expect(TIPS.every(tip => tip.text.length > 20)).toBe(true);
  });

  it('seeds the five-contributor privacy rule', () => {
    expect(TIPS.some(tip => /five distinct approved contributors/.test(tip.text))).toBe(true);
  });

  it('keeps owner-panel-only claims on recruiter tips, never on shared ones', () => {
    // The "Other quarters" bucket exists only in a listing owner's panel; public
    // trends instead suppress small quarters outright. A tip may claim it only
    // where it is true, so it must never ride on a tip shared with candidates.
    for (const tip of TIPS) {
      if (tip.text.includes('Other quarters')) expect(tip.audience).toBe('recruiter');
    }
  });

  it('filters by audience: recruiters never see candidate-only tips and vice versa', () => {
    const candidateTips = tipsForRole(TIPS, 'candidate');
    const recruiterTips = tipsForRole(TIPS, 'recruiter');
    expect(new Set(candidateTips.map(tip => tip.audience))).toEqual(new Set(['candidate', 'both']));
    expect(new Set(recruiterTips.map(tip => tip.audience))).toEqual(new Set(['recruiter', 'both']));
    // Both audiences stay non-empty, whatever a later edit does to the file.
    expect(candidateTips.length).toBeGreaterThan(0);
    expect(recruiterTips.length).toBeGreaterThan(0);
    // Everyone other than a recruiter — the moderator, anonymous visitors —
    // sees the candidate set.
    expect(tipsForRole(TIPS, 'moderator')).toEqual(candidateTips);
    expect(tipsForRole(TIPS, null)).toEqual(candidateTips);
    expect(tipsForRole(TIPS, undefined)).toEqual(candidateTips);
  });

  it('picks one tip at random from the given list', () => {
    const list: Tip[] = [
      { audience: 'candidate', text: 'first' },
      { audience: 'recruiter', text: 'second' },
      { audience: 'both', text: 'third' },
    ];
    expect(pickTip(list, () => 0)).toBe(list[0]);
    expect(pickTip(list, () => 0.5)).toBe(list[1]);
    expect(pickTip(list, () => 0.999)).toBe(list[2]);
    expect(pickTip([], () => 0)).toBeNull();
    expect(TIPS).toContain(pickTip(tipsForRole(TIPS, 'recruiter')) as Tip);
  });

  it('throws on a malformed tips file instead of rendering a broken page', () => {
    expect(() => loadTips([])).toThrow('non-empty');
    expect(() => loadTips('nope')).toThrow('non-empty');
    expect(() => loadTips([{ audience: 'everyone', text: 'x' }])).toThrow('invalid audience');
    expect(() => loadTips([{ audience: 'both', text: '' }])).toThrow('invalid text');
    expect(() => loadTips([{ audience: 'both' }])).toThrow('invalid text');
    expect(() => loadTips(['a plain string'])).toThrow('must be an object');
  });
});
