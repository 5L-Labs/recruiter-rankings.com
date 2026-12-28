import { test, expect } from '@playwright/test';

// The permanent browser journey (RR-33 Tests 3A item 5). Nothing is mocked:
// this drives the real production build against the disposable journey
// database (scripts/journey-db.sh: committed snapshot + migrations + RR-31
// fixture) through the whole RR-20 workflow, exactly as a visitor would:
//
//   signed-out gate → reviewer persona sign-in → one-tap review form
//   (tap-to-clear dimensions, pills) → submission pending → owner token
//   sign-in → approval publishes the aggregate at the fifth distinct approved
//   contributor → removal takes it back below the threshold and hides it.
//
// The data premises are pinned by journey-db.sh: the fixture persona
// "Seed Reviewer 02" has no review on the target, and the target below has
// exactly four distinct approved contributors.

const SLUG = '2F684B7B'; // Arturo Braun — four distinct approved contributors
const NAME = 'Arturo Braun';
const PERSONA = 'Seed Reviewer 02';
const PROFILE = `/recruiter/${SLUG}`;
const HIDDEN_COPY =
  'Aggregate scores appear once 5 distinct approved contributors have rated this recruiter.';

test('a review crosses the five-contributor threshold through the real UI', async ({ page, request }) => {
  // 1. Signed out, /submit is a gate: the sign-in link carries the way back.
  await page.goto('/submit');
  await expect(page.getByRole('heading', { name: 'Sign in first' })).toBeVisible();
  const signIn = page.getByRole('link', { name: 'Sign in to share a review →' });
  await expect(signIn).toHaveAttribute('href', /\/signin\?next=%2Fsubmit$/);
  await signIn.click();
  await expect(page).toHaveURL(/\/signin\?next=%2Fsubmit$/);

  // 2. Sign in as the fixture reviewer persona; ?next= returns to the form.
  await page.getByRole('button', { name: `${PERSONA} · reviewer` }).click();
  await expect(page).toHaveURL(/\/submit$/);
  await expect(page.getByRole('heading', { name: 'Who did you work with?' })).toBeVisible();

  // 3. Pick the target.
  const picker = page.locator('#key');
  await expect(picker.locator('option', { hasText: `${NAME} (recruiter)` })).toHaveCount(1);
  await picker.selectOption(`recruiter:${SLUG}`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: NAME, exact: true })).toBeVisible();

  // 4. Rate on the one-tap form: overall score, month, both pill groups, and a
  //    dimension row whose tap-to-clear gesture is exercised on the way.
  await page.locator('#rating').selectOption('4');
  await page.locator('#occurredAt').fill('2026-06');
  const recommendYes = page.getByRole('button', { name: 'Yes', exact: true });
  await recommendYes.click();
  await expect(recommendYes).toHaveAttribute('aria-pressed', 'true');
  const outcomeHired = page.getByRole('button', { name: 'Hired', exact: true });
  await outcomeHired.click();
  await expect(outcomeHired).toHaveAttribute('aria-pressed', 'true');

  const firstRow = page.getByRole('group', { name: 'Expectation management' });
  const misTapped = firstRow.getByRole('button', { name: '3', exact: true });
  await misTapped.click();
  await expect(misTapped).toHaveAttribute('aria-pressed', 'true');
  await misTapped.click(); // the same value again clears the score
  await expect(misTapped).toHaveAttribute('aria-pressed', 'false');
  await firstRow.getByRole('button', { name: '4', exact: true }).click();
  const secondRow = page.getByRole('group', { name: 'Responsiveness' });
  await secondRow.getByRole('button', { name: '5', exact: true }).click();
  await expect(page.getByText('2 of 5 rated')).toBeVisible();

  // 5. Submit: the review lands pending, and the profile stays hidden — the
  //    pending review is not an approved contributor.
  await page.getByRole('button', { name: 'Share review →' }).click();
  await expect(page).toHaveURL(new RegExp(`/recruiter/${SLUG}\\?submitted=1$`));
  await expect(page.getByText('Thanks — your review is pending moderation.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Getting the full picture' })).toBeVisible();
  await expect(page.getByText(HIDDEN_COPY)).toBeVisible();

  // 6. Sign out, then in as the owner with the moderation token.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.goto('/signin');
  await page.locator('#ownerToken').fill('rr-journey-owner-token-0123456789');
  await page.getByRole('button', { name: 'Sign in as owner' }).click();
  await expect(page).toHaveURL(/\/$/);

  // 7. Approve the journey's review in the pending queue.
  await page.goto('/moderate');
  const pendingPanel = page.locator('section.panel').filter({
    has: page.getByRole('heading', { name: 'Pending reviews' }),
  });
  const pendingRow = pendingPanel
    .locator('tbody tr')
    .filter({ hasText: NAME })
    .filter({ hasText: PERSONA });
  await expect(pendingRow).toHaveCount(1);
  await pendingRow.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(pendingRow).toHaveCount(0);

  // 8. Five distinct approved contributors: the aggregate publishes.
  await page.goto(PROFILE);
  const overall = page.locator('.overall');
  await expect(overall).toBeVisible();
  await expect(overall.getByText('out of 5 · 5 reviews')).toBeVisible();

  // 9. Take the review down: the target drops below the threshold and the
  //    aggregate disappears everywhere again.
  await page.goto('/moderate');
  const publishedPanel = page.locator('section.panel').filter({
    has: page.getByRole('heading', { name: 'Take one down' }),
  });
  const publishedRow = publishedPanel
    .locator('tbody tr')
    .filter({ hasText: NAME })
    .filter({ hasText: PERSONA });
  await expect(publishedRow).toHaveCount(1);
  await publishedRow.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(publishedRow).toHaveCount(0);

  await page.goto(PROFILE);
  await expect(page.getByRole('heading', { name: 'Getting the full picture' })).toBeVisible();
  await expect(page.getByText(HIDDEN_COPY)).toBeVisible();
  await expect(page.locator('.overall')).toHaveCount(0);

  // The public JSON surface agrees with the HTML (RR-33 3A item 5): below the
  // threshold it carries identity only — no count, average or dimensions — so
  // the aggregate is gone from every public surface, not just the profile
  // page. Read through the request fixture, an isolated context that shares
  // nothing with the browser, so the check is a stranger's read — the public
  // surface itself, not the owner's session.
  const json = await request.get(`/api/recruiter/${SLUG}`);
  expect(json.status()).toBe(200);
  const payload = await json.json();
  expect(payload.slug).toBe(SLUG);
  expect(payload.displayName).toBe(NAME);
  expect(payload.count).toBeUndefined();
  expect(payload.average).toBeUndefined();
  expect(payload.dimensions).toBeUndefined();
});
