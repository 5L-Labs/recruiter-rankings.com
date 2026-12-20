import { describe, expect, it } from 'vitest';
import { CATEGORIES, DIMENSIONS, DIMENSION_LABELS, loadCategories } from './categories';

// RR-26: the category list is one editable file (rr8/categories.json). These pin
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

  it('excludes the retired legacy categories', () => {
    for (const retired of ['candidate_understanding', 'fairness_inclusivity', 'feedback_quality', 'timeline_management'])
      expect(DIMENSIONS).not.toContain(retired);
  });

  it('rejects a malformed list instead of loading it', () => {
    expect(() => loadCategories([])).toThrow('non-empty');
    expect(() => loadCategories('nope')).toThrow('non-empty');
    expect(() => loadCategories([{ key: 'ok', label: 'Ok' }, { key: 'ok', label: 'Duplicate' }])).toThrow('more than once');
    expect(() => loadCategories([{ key: 'Bad-Key', label: 'Bad' }])).toThrow('invalid key');
    expect(() => loadCategories([{ key: 'nolabel' }])).toThrow('invalid label');
    expect(() => loadCategories([{ audience: 'both' }])).toThrow('invalid key');
    expect(() => loadCategories(['a plain string'])).toThrow('must be an object');
  });
});
