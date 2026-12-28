import { COLUMNS, MAX_ROWS } from '../reviews/bulk';
import { CONTACT_MAX, MESSAGE_MAX } from './intake';

// RR-36: the ?error= query carries a short code, never text. A page renders only the
// fixed message registered for that code, so a crafted link can no longer put words
// of the sender's choosing into a trusted-looking error banner. back() maps each
// visitor-facing message (the store's and forms' UserError messages and the actions'
// fallbacks) to its code; anything unregistered becomes the generic code. The
// registry test scans the source so a new message cannot ship without a code.
export const GENERIC_BANNER = 'error';
export const BANNERS: Readonly<Record<string, string>> = Object.freeze({
  [GENERIC_BANNER]: 'Something went wrong; please try again',
  "firm-id-must-be-a-number": "firm id must be a number",
  "target-kind-must-be-recruiter-or-firm": "target_kind must be recruiter or firm",
  "unknown-contributor": "unknown contributor",
  "contributor-is-not-a-reviewer": "contributor is not a reviewer",
  "contributor-is-quarantined": "contributor is quarantined",
  "overall-must-be-an-integer-from-1-to-5": "overall must be an integer from 1 to 5",
  "at-least-one-dimension-score-is-required": "at least one dimension score is required",
  "invalid-occurred-date-yyyy-mm-dd": "invalid occurred date (YYYY-MM-DD)",
  "invalid-outcome": "invalid outcome",
  "would-recommend-must-be-true-or-false": "would_recommend must be true or false",
  "forbidden": "Forbidden",
  "csv-is-larger-than-1mb": "CSV is larger than 1MB",
  "csv-needs-a-header-row-and-at-least-one": "CSV needs a header row and at least one data row",
  "reason-required": "Reason required",
  "not-found": "Not found",
  "already-quarantined": "Already quarantined",
  "not-quarantined": "Not quarantined",
  "pick-a-response-type": "Pick a response type",
  "quarantined": "Quarantined",
  "invalid-response-reference": "Invalid response reference",
  "not-found-or-forbidden": "Not found or forbidden",
  "only-approved-feedback-can-be-answered": "Only approved feedback can be answered",
  "reply-slots-open-once-your-listing-publi": "Reply slots open once your listing publishes",
  "duplicate-reply": "Duplicate reply",
  "invalid-action": "Invalid action",
  "invalid-transition-or-not-found": "Invalid transition or not found",
  "invalid-rating": "Invalid rating",
  "invalid-occurred-date": "Invalid occurred date",
  "invalid-outcome-2": "Invalid outcome",
  "invalid-would-recommend": "Invalid would-recommend",
  "submission-limit": "Submission limit",
  "duplicate": "Duplicate",
  "sign-in-first": "Sign in first",
  "your-account-cannot-do-that": "Your account cannot do that",
  "only-the-owner-can-moderate": "Only the owner can moderate",
  "demo-sign-in-is-disabled-use-clerk-sign": "Demo sign-in is disabled; use Clerk sign-in",
  "owner-sign-in-failed": "Owner sign-in failed",
  "unknown-account": "Unknown account",
  "public-sign-up-offers-reviewer-or-recrui": "Public sign-up offers reviewer or recruiter only",
  "could-not-create-the-account": "Could not create the account",
  "clerk-sign-in-is-not-configured-in-this": "Clerk sign-in is not configured in this environment",
  "could-not-register-the-account": "Could not register the account",
  "pick-a-region": "Pick a region",
  "could-not-register-the-listing": "Could not register the listing",
  "invalid-decision": "Invalid decision",
  "could-not-decide-the-claim": "Could not decide the claim",
  "invalid-recommendation": "Invalid recommendation",
  "pick-a-recruiter-or-firm": "Pick a recruiter or firm",
  "could-not-submit-the-review": "Could not submit the review",
  "could-not-moderate-the-review": "Could not moderate the review",
  "could-not-submit-the-response": "Could not submit the response",
  "could-not-moderate-the-response": "Could not moderate the response",
  "a-reason-is-required-to-quarantine-a-con": "A reason is required to quarantine a contributor",
  "could-not-quarantine-the-contributor": "Could not quarantine the contributor",
  "could-not-lift-the-quarantine": "Could not lift the quarantine",
  "choose-a-csv-file-first": "Choose a CSV file first",
  "could-not-read-the-file": "Could not read the file",
  "could-not-import-the-file": "Could not import the file",
  "could-not-approve-the-batch": "Could not approve the batch",
  "could-not-submit-the-request": "Could not submit the request",
  "could-not-decide-the-request": "Could not decide the request",
  "could-not-delete-the-private-content": "Could not delete the private content",
  "a-listing-name-is-required": "A listing name is required",
  "the-linkedin-profile-url-looks-invalid": "The LinkedIn profile URL looks invalid",
  "too-many-new-listings-right-now-try-agai": "Too many new listings right now; try again later",
  "unknown-firm": "Unknown firm",
  "slug-collision-try-again": "Slug collision; try again",
  "not-found-or-already-decided": "Not found or already decided",
  "sign-in-with-clerk-first": "Sign in with Clerk first",
  "this-account-is-the-configured-owner-it": "This account is the configured owner; it needs no registration",
  "public-sign-up-offers-reviewer-or-recrui-2": "Public sign-up offers reviewer or recruiter only; moderation is owner-only",
  "could-not-verify-your-linkedin-connectio": "Could not verify your LinkedIn connection with Clerk; try again",
  "your-clerk-account-needs-a-linkedin-conn": "Your Clerk account needs a LinkedIn connection to register",
  "invalid-submission": "Invalid submission",
  "pick-a-valid-request-type": "Pick a valid request type",
  "a-message-is-required": "A message is required",
  "invalid-listing-reference": "Invalid listing reference",
  "that-listing-does-not-exist": "That listing does not exist",
  "too-many-requests-right-now-try-again-la": "Too many requests right now; try again later",
  "not-found-or-already-purged": "Not found or already purged",
  "sign-in-is-disabled": "Sign-in is disabled",
  "a-display-name-is-required": "A display name is required",
  "too-many-new-accounts-from-here-right-no": "Too many new accounts from here right now; try again later or pick a fixture persona",
  "that-is-not-the-owner-token-for-this-dem": "That is not the owner token for this demo",
  "no-owner-moderator-is-configured-for-thi": "No owner moderator is configured for this demo",
  'too-many-owner-sign-in-attempts': 'Too many owner sign-in attempts; try again later',
  // Messages built from constants: fixed per deployment, so registered as computed.
  'bulk-header-columns': `Header must be exactly these columns, in order: ${COLUMNS.join(', ')}`,
  'intake-message-too-long': `The message is too long (${MESSAGE_MAX} characters at most)`,
  'intake-contact-too-long': `That contact detail is too long (${CONTACT_MAX} characters at most)`,
  'bulk-row-limit': `CSV exceeds the ${MAX_ROWS} row limit`,
  'intake-correction-needs-target': 'A correction needs a recruiter or firm to point at',
  'intake-takedown-needs-target': 'A takedown needs a recruiter or firm to point at',
  ...Object.fromEntries(['batchId', 'claimId', 'firmId', 'replyId', 'requestId', 'reviewId', 'userId']
    .map(name => [`invalid-${name.toLowerCase()}`, `Invalid ${name}`])),
});

const CODE_FOR = new Map(Object.entries(BANNERS).map(([code, message]) => [message, code]));

export function bannerCode(message: string): string {
  return CODE_FOR.get(message) ?? GENERIC_BANNER;
}

// The banner text for a ?error= value: registered codes only, everything else nothing.
export function bannerText(code: unknown): string | undefined {
  return typeof code === 'string' && Object.hasOwn(BANNERS, code) ? BANNERS[code] : undefined;
}
