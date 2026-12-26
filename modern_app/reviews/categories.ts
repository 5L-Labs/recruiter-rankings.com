// The one editable list of review categories (RR-26). Every surface that
// shows, accepts, or counts a category reads this list — the submission form,
// bulk CSV import, the store, public profiles, firm rollups, the quarterly
// report and the JSON API. A non-developer edits reviews/categories.json; a
// malformed file throws at import time, so the build fails instead of a page.
import raw from './categories.json';

export type Category = { key: string; label: string; blurb: string };

// Pure so tests can exercise malformed files without touching this one.
export function loadCategories(raw: unknown): Category[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error('the category list must be a non-empty array');
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new Error(`category ${index} must be an object`);
    const { key, label, blurb } = entry as Record<string, unknown>;
    if (typeof key !== 'string' || !/^[a-z_]+$/.test(key))
      throw new Error(`category ${index} has an invalid key: ${JSON.stringify(key)}`);
    if (typeof label !== 'string' || !label.trim())
      throw new Error(`category ${index} ("${key}") has an invalid label`);
    // RR-29: the one-sentence explanation of what the category evaluates, shown
    // on the methodology page. Required so a category added without its blurb
    // fails the build instead of rendering an unexplained card.
    if (typeof blurb !== 'string' || !blurb.trim() || blurb.length > 200)
      throw new Error(`category ${index} ("${key}") has an invalid blurb`);
    if (seen.has(key)) throw new Error(`the category list names "${key}" more than once`);
    seen.add(key);
    return { key, label, blurb };
  });
}

export const CATEGORIES = loadCategories(raw);
// The store keys, in list order. `timeline_management` became
// `expectation_management` in migration 0007; the dropped legacy categories
// (candidate_understanding, fairness_inclusivity, feedback_quality) stay in
// the database but are never accepted, shown, or counted again.
export const DIMENSIONS: readonly string[] = CATEGORIES.map(category => category.key);
export const DIMENSION_LABELS: Readonly<Record<string, string>> =
  Object.fromEntries(CATEGORIES.map(category => [category.key, category.label]));
export const DIMENSION_BLURBS: Readonly<Record<string, string>> =
  Object.fromEntries(CATEGORIES.map(category => [category.key, category.blurb]));
