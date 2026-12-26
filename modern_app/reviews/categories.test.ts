import { describe, expect, it } from 'vitest';
import { CATEGORIES, DIMENSIONS, DIMENSION_LABELS, loadCategories } from './categories';

// RR-26: the category list is one editable file (reviews/categories.json). These pin
// the committed list and the loader's refusal of a malformed file — the import-time
// validation is what makes a bad edit fail the build instead of a page.
describe('RR-26 category list', () => {
  it('loads the committed list: five categories with labels, in list order', () => {
    expect(DIMENSIONS).toEqual([
      'expectation_management', 'job_match_quality', 'professionalism_respect', 'responsiveness', 'role_clarity']);
    expect(CATEGORIES.map(category => category.label)).toEqual([
      'Expectation management', 'Job–role match quality', 'Professionalism and respect',
      'Responsiveness', 'Clarity and accuracy of role description']);
    expect(DIMENSION_LABELS['expectation_management']).toBe('Expectation management');
  });

  it('gives every category the one-sentence blurb the methodology page shows (RR-29)', () => {
    // A blurb is required per category, so a category added to the list without
    // its explanation fails the load (and the build) rather than rendering an
    // unexplained methodology card.
    for (const category of CATEGORIES)
      expect(category.blurb.trim().length).toBeGreaterThan(10);
    expect(CATEGORIES.map(category => category.blurb)).toEqual([
      'Whether the recruiter set honest expectations about the role, the process and the timeline.',
      'How well the roles you were shown matched your skills, seniority and goals.',
      'How respectfully you were treated at every step of the process.',
      'How quickly and clearly the recruiter kept you informed.',
      'How accurately the described role matched the actual opportunity.']);
  });

  it('excludes the retired legacy categories', () => {
    for (const retired of ['candidate_understanding', 'fairness_inclusivity', 'feedback_quality', 'timeline_management'])
      expect(DIMENSIONS).not.toContain(retired);
  });

  it('rejects a malformed list instead of loading it', () => {
    expect(() => loadCategories([])).toThrow('non-empty');
    expect(() => loadCategories('nope')).toThrow('non-empty');
    expect(() => loadCategories([{ key: 'ok', label: 'Ok', blurb: 'Fine.' }, { key: 'ok', label: 'Duplicate', blurb: 'Fine too.' }])).toThrow('more than once');
    expect(() => loadCategories([{ key: 'Bad-Key', label: 'Bad' }])).toThrow('invalid key');
    expect(() => loadCategories([{ key: 'nolabel' }])).toThrow('invalid label');
    expect(() => loadCategories([{ key: 'noblurb', label: 'Ok' }])).toThrow('invalid blurb');
    expect(() => loadCategories([{ audience: 'both' }])).toThrow('invalid key');
    expect(() => loadCategories(['a plain string'])).toThrow('must be an object');
  });
});
