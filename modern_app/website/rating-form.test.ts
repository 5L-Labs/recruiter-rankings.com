import { describe, expect, it } from 'vitest';
import { DIMENSIONS } from '../reviews/categories';
import { OUTCOMES } from '../reviews/reviews';
import { OUTCOME_LABELS } from './labels';
import {
  initialScores, tapDimension, ratedCount, ratedCountLabel,
  RECOMMEND_PILLS, outcomePills, SUBMIT_NOTE,
} from './rating-form';

// RR-32: the pure logic behind the one-tap review form — what a tap does, what
// the live counter reads, and the exact pill labels the owner fixed (the
// designer's generic template names are not used; the store's own enum is).

describe('RR-32 rating rows: one tap sets, a second tap on the same number clears', () => {
  it('starts with every category unrated', () => {
    expect(initialScores()).toEqual(Object.fromEntries(DIMENSIONS.map(dimension => [dimension, ''])));
  });

  it('sets a score on tap and clears it when the same number is tapped again', () => {
    let scores = initialScores();
    scores = tapDimension(scores, 'responsiveness', '4');
    expect(scores.responsiveness).toBe('4');
    scores = tapDimension(scores, 'responsiveness', '4');
    expect(scores.responsiveness).toBe('');
  });

  it('switches to a different number without clearing first', () => {
    let scores = tapDimension(initialScores(), 'responsiveness', '4');
    scores = tapDimension(scores, 'responsiveness', '2');
    expect(scores.responsiveness).toBe('2');
  });

  it('never touches another row', () => {
    const scores = tapDimension(tapDimension(initialScores(), DIMENSIONS[0], '5'), 'responsiveness', '3');
    expect(scores[DIMENSIONS[0]]).toBe('5');
    expect(scores.responsiveness).toBe('3');
    expect(ratedCount(scores)).toBe(2);
  });
});

describe('RR-32 live counter', () => {
  it('counts only rated rows, out of the full category list', () => {
    let scores = initialScores();
    expect(ratedCountLabel(scores)).toBe(`0 of ${DIMENSIONS.length} rated`);
    scores = tapDimension(scores, DIMENSIONS[0], '5');
    expect(ratedCountLabel(scores)).toBe(`1 of ${DIMENSIONS.length} rated`);
    scores = tapDimension(scores, DIMENSIONS[1], '3');
    scores = tapDimension(scores, DIMENSIONS[2], '1');
    expect(ratedCountLabel(scores)).toBe(`3 of ${DIMENSIONS.length} rated`);
    // Clearing one row drops the count again — the counter is live, not cached.
    scores = tapDimension(scores, DIMENSIONS[1], '3');
    expect(ratedCountLabel(scores)).toBe(`2 of ${DIMENSIONS.length} rated`);
  });
});

describe('RR-32 pills: the owner-fixed labels, not the spec template', () => {
  it('offers exactly yes, no, and the skipped question', () => {
    expect(RECOMMEND_PILLS).toEqual([
      { value: 'yes', label: 'Yes' },
      { value: 'no', label: 'No' },
      { value: '', label: 'Skip' },
    ]);
  });

  it('offers the store\'s own outcomes and labels, plus prefer-not-to-say', () => {
    expect(outcomePills(OUTCOMES, OUTCOME_LABELS)).toEqual([
      { value: 'hired', label: 'Hired' },
      { value: 'declined_offer', label: 'Declined an offer' },
      { value: 'ghosted', label: 'No response' },
      { value: 'still_interviewing', label: 'Still interviewing' },
      { value: '', label: 'Prefer not to say' },
    ]);
  });

  it('keeps every pill value one the action layer already accepts', () => {
    // The recommend pills carry exactly the values wouldRecommendFrom maps;
    // the outcome pills carry the store enum or the empty skip.
    for (const pill of RECOMMEND_PILLS) expect(['yes', 'no', '']).toContain(pill.value);
    for (const pill of outcomePills(OUTCOMES, OUTCOME_LABELS))
      expect([...OUTCOMES, '']).toContain(pill.value);
  });
});

describe('RR-32 submit note', () => {
  it('says structured-only, moderated, and the five-contributor threshold', () => {
    expect(SUBMIT_NOTE).toMatch(/no free text/i);
    expect(SUBMIT_NOTE).toMatch(/waits for a moderator/i);
    expect(SUBMIT_NOTE).toMatch(/5 distinct approved contributors/);
  });
});
