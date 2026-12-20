// Display labels for the eight RR-8 quality dimensions, shared by the profile page and JSON.
export const DIMENSION_LABELS = {
  candidate_understanding: 'Understanding candidate needs',
  fairness_inclusivity: 'Fairness and inclusivity',
  feedback_quality: 'Feedback quality',
  job_match_quality: 'Job–role match quality',
  professionalism_respect: 'Professionalism and respect',
  responsiveness: 'Responsiveness',
  role_clarity: 'Clarity and accuracy of role description',
  timeline_management: 'Timeline management',
} as const;

export const OUTCOME_LABELS = {
  hired: 'Hired',
  declined_offer: 'Declined an offer',
  ghosted: 'No response',
  still_interviewing: 'Still interviewing',
} as const;
