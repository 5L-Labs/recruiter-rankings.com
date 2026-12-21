// Display labels for the RR-8 categories, shared by the profile page and JSON.
// The list itself (keys, labels and blurbs) lives in one place: rr8/categories.json
// (RR-26). This file only keeps the outcome labels.
export { DIMENSION_LABELS, DIMENSION_BLURBS } from '../rr8/categories';

export const OUTCOME_LABELS = {
  hired: 'Hired',
  declined_offer: 'Declined an offer',
  ghosted: 'No response',
  still_interviewing: 'Still interviewing',
} as const;
