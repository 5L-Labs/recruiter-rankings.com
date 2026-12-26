// RR-27 Flash Tips: the profile sidebar rotates one short, true tip per page
// view. A non-developer edits flash-tips.json — a plain JSON array of
// { audience, text } entries, tagged "candidate", "recruiter" or "both".
// The file is validated at module load, so a malformed file fails the build
// (and the test run) instead of rendering a broken page.
import raw from './flash-tips.json';

export type TipAudience = 'candidate' | 'recruiter' | 'both';
export type Tip = { audience: TipAudience; text: string };

// Pure so tests can exercise malformed files without touching this one.
export function loadTips(raw: unknown): Tip[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error('the tips file must be a non-empty array');
  return raw.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new Error(`tip ${index} must be an object`);
    const { audience, text } = entry as Record<string, unknown>;
    if (audience !== 'candidate' && audience !== 'recruiter' && audience !== 'both')
      throw new Error(`tip ${index} has an invalid audience: ${JSON.stringify(audience)}`);
    if (typeof text !== 'string' || !text.trim())
      throw new Error(`tip ${index} (${audience}) has invalid text`);
    return { audience, text };
  });
}

export const TIPS = loadTips(raw);

// Recruiters see recruiter and both tips; everyone else — reviewers, the
// moderator, anonymous visitors — sees candidate and both tips. A recruiter
// never gets a candidate-only tip and vice versa.
export function tipsForRole(tips: Tip[], role: string | null | undefined): Tip[] {
  const audience: TipAudience = role === 'recruiter' ? 'recruiter' : 'candidate';
  return tips.filter(tip => tip.audience === audience || tip.audience === 'both');
}

// One tip at random; null only for an empty list, which the loader forbids.
export function pickTip(tips: Tip[], random: () => number = Math.random): Tip | null {
  if (!tips.length) return null;
  return tips[Math.floor(random() * tips.length)] ?? null;
}
