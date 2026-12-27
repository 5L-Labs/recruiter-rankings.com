// RR-32: the interactive review form's logic, kept pure so node tests cover it
// (the repo has no DOM test environment; the browser pass verifies the wiring).
// The React layer in app/submit/review-form.tsx renders what these produce and
// submits exactly the FormData submitReviewAction has always read: the hidden
// inputs keep the old field names and values, so store validation, rate limits
// and the moderation queue are untouched.

import { DIMENSIONS } from '../reviews/categories';

// Per-dimension scores: '' is unrated, otherwise '1'..'5'.
export type DimensionScores = Record<string, string>;
export type Pill = { value: string; label: string };

// Every category starts unrated — the "N/A" state is the default, not a pick.
export function initialScores(): DimensionScores {
  return Object.fromEntries(DIMENSIONS.map(dimension => [dimension, '']));
}

// One tap sets the score; tapping the already-selected number clears it back to
// unrated — one gesture replaces the old N/A dropdown round-trip.
export function tapDimension(scores: DimensionScores, dimension: string, value: string): DimensionScores {
  return { ...scores, [dimension]: scores[dimension] === value ? '' : value };
}

export function ratedCount(scores: DimensionScores): number {
  return DIMENSIONS.reduce((count, dimension) => (scores[dimension] ? count + 1 : count), 0);
}

// The live counter in the section header ("0 of 5 rated"), tabular-nums in CSS.
export function ratedCountLabel(scores: DimensionScores): string {
  return `${ratedCount(scores)} of ${DIMENSIONS.length} rated`;
}

// The recommend pills. "Skip" is the skipped question (RR-24: '' stays
// unanswered — never "No"), the same empty value the old select's
// "Prefer not to say" option carried.
export const RECOMMEND_PILLS: readonly Pill[] = [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
  { value: '', label: 'Skip' },
];

// The outcome pills: the store's own enum and labels, plus "Prefer not to say"
// as the neutral value. The designer's template names ("Got an offer",
// "Interviewed", "Withdrew", "Ghosted") are deliberately NOT used — what a
// reviewer picks must be exactly an outcome rr8 accepts and displays elsewhere.
// The enum arrives as an argument (from the server page) because its home,
// reviews/reviews.ts, imports the database pool and must stay out of client bundles.
export function outcomePills(outcomes: readonly string[], labels: Readonly<Record<string, string>>): readonly Pill[] {
  return [...outcomes.map(outcome => ({ value: outcome, label: labels[outcome] ?? outcome })), { value: '', label: 'Prefer not to say' }];
}

// The calm one-line note beside the submit button: structured-only, moderated,
// and the threshold public scores stand on.
export const SUBMIT_NOTE =
  'No free text — structured scores only. Your review waits for a moderator and joins the public scores once 5 distinct approved contributors have rated this profile.';
