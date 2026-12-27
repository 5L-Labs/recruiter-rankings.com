import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertCompany, insertRecruiter, pool, resetDb } from '../src/test/db';
import { dropTestTables } from '../src/test/db-guard';
import { moderate, submit, submitFirm, type Actor } from '../reviews/reviews';
import { directoryEntries, directoryFacets, directoryHref, firmFilterSuggestion, normalizeDirectoryFilters, publicRecruiterProfile, publicFirmProfile, publicJson, sitemapEntries, firmContext, rosterContext, listingOptions, splitPublishedRows, profileSubtitle } from './listings';
import { GET as directoryApi } from './app/api/directory/route';
import robots from './app/robots';
import { origin } from './app/origin';

const SLUG = 'ab12cd34';
let firmId: number;
let candidates: Actor[] = [];
let moderator: Actor;

const score = (n: number) => ({ rating: n, dimensions: { responsiveness: n, role_clarity: n } });

beforeAll(async () => {
  await dropTestTables(pool, { demo: true });
  await pool.query(await readFile(new URL('../reviews/schema.sql', import.meta.url), 'utf8'));
  await pool.query(await readFile(new URL('./demo-schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await resetDb();
  await insertRecruiter({ name: 'Synthetic Name', slug: SLUG });
  firmId = await insertCompany('Synthetic Firm');
  const users = await pool.query(`INSERT INTO users (email_hmac, role, created_at, updated_at)
    SELECT 'rr20-listings-' || n, CASE WHEN n = 7 THEN 'moderator' ELSE 'candidate' END, now(), now()
    FROM generate_series(1, 7) n RETURNING id, role`);
  candidates = users.rows.filter(row => row.role === 'candidate').map(row => ({ userId: Number(row.id), role: 'candidate' as const }));
  moderator = { userId: Number(users.rows[6].id), role: 'moderator' as const };
});
afterAll(() => pool.end());

// Approve the first n candidate reviews for both targets, and return their ids.
async function approveFirst(target: 'recruiter' | 'firm', n: number) {
  const ids: number[] = [];
  for (const candidate of candidates.slice(0, n)) {
    const id = target === 'recruiter' ? await submit(candidate, await recruiterId(), score(4)) : await submitFirm(candidate, firmId, score(5));
    ids.push(id);
  }
  for (const id of ids) await moderate(moderator, id, 'approve');
  return ids;
}

async function recruiterId() {
  const { rows } = await pool.query('SELECT id::int AS id FROM recruiters WHERE public_slug = $1', [SLUG]);
  return Number(rows[0].id);
}

describe('threshold on every public surface', () => {
  it('hides aggregates below five distinct approved contributors everywhere at once', async () => {
    await approveFirst('recruiter', 4);
    await approveFirst('firm', 4);
    const meta = { verified: false, verification: null };
    const hiddenProfile = { slug: SLUG, displayName: 'Synthetic Name', meta };
    expect(await publicRecruiterProfile(SLUG)).toEqual(hiddenProfile);
    expect(await publicFirmProfile(firmId)).toEqual({ id: firmId, displayName: 'Synthetic Firm' });
    expect(await publicJson('recruiter', SLUG)).toEqual(hiddenProfile);
    expect(await publicJson('firm', firmId)).toEqual({ id: firmId, displayName: 'Synthetic Firm' });
    // No directory card, JSON directory entry, sitemap key or firm row leaks a count or average.
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).toMatchObject({ name: 'Synthetic Name', verified: false });
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).not.toHaveProperty('average');
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).not.toHaveProperty('topTrait');
    expect((await directoryEntries({ q: 'synthetic firm' })).entries).toEqual([
      { kind: 'firm', key: String(firmId), name: 'Synthetic Firm', subtitle: 'Recruiting firm', verified: true, verification: null },
    ]);
    expect(await sitemapEntries()).toContainEqual({ kind: 'recruiter', key: SLUG });
    expect(await sitemapEntries()).toContainEqual({ kind: 'firm', key: String(firmId) });
  });

  it('publishes aggregates on every surface once the threshold is met', async () => {
    await approveFirst('recruiter', 5);
    await approveFirst('firm', 5);
    expect(await publicRecruiterProfile(SLUG)).toMatchObject({ count: 5, average: 4, dimensions: { responsiveness: 4, role_clarity: 4 } });
    expect(await publicJson('recruiter', SLUG)).toMatchObject({ count: 5, average: 4 });
    expect(await publicJson('firm', firmId)).toMatchObject({ count: 5, average: 5 });
    expect(await publicFirmProfile(firmId)).toMatchObject({ count: 5, average: 5 });
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).toMatchObject({ average: 4, count: 5, verified: false });
  });

  it('flips every public surface across the threshold, in both directions', async () => {
    // Four distinct approved contributors keep the aggregate hidden...
    const approved = await approveFirst('recruiter', 4);
    expect(await publicRecruiterProfile(SLUG)).toEqual({ slug: SLUG, displayName: 'Synthetic Name', meta: { verified: false, verification: null } });
    expect(await publicJson('recruiter', SLUG)).toEqual({ slug: SLUG, displayName: 'Synthetic Name', meta: { verified: false, verification: null } });
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).not.toHaveProperty('count');

    // ...the fifth publishes it on every read path at once...
    const fifth = await submit(candidates[4], await recruiterId(), score(4));
    await moderate(moderator, fifth, 'approve');
    expect(await publicRecruiterProfile(SLUG)).toMatchObject({ count: 5, average: 4 });
    expect(await publicJson('recruiter', SLUG)).toMatchObject({ count: 5, average: 4 });
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).toMatchObject({ count: 5, average: 4 });

    // ...and removing one approved review drops it back below the threshold,
    // hiding the aggregate everywhere again — the same store drives all surfaces.
    await moderate(moderator, approved[0], 'remove');
    expect(await publicRecruiterProfile(SLUG)).toEqual({ slug: SLUG, displayName: 'Synthetic Name', meta: { verified: false, verification: null } });
    expect(await publicJson('recruiter', SLUG)).toEqual({ slug: SLUG, displayName: 'Synthetic Name', meta: { verified: false, verification: null } });
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).not.toHaveProperty('count');
  });

  it('carries the top-trait chip only on a published recruiter card (RR-28)', async () => {
    await approveFirst('recruiter', 5);
    await approveFirst('firm', 5);
    const entries = (await directoryEntries()).entries;
    // Every publishable category ties at 4, so the chip resolves to the earlier
    // category on the list: responsiveness, not role_clarity.
    expect(entries.find(entry => entry.key === SLUG)).toMatchObject({
      topTrait: { dimension: 'responsiveness', average: 4 },
    });
    // A firm card never carries a trait, even when it publishes.
    expect(entries.find(entry => entry.key === String(firmId))).not.toHaveProperty('topTrait');
  });

  it('reflects verification and firm membership in profile metadata', async () => {
    await pool.query(`UPDATE recruiters SET verified_at = now(), region = 'EU', company_id = $1 WHERE public_slug = $2`, [firmId, SLUG]);
    const profile = await publicRecruiterProfile(SLUG);
    // A legacy verified_at marker (the old LinkedIn verification flow) reads as
    // LinkedIn-verified even with no claim in the new store.
    expect(profile?.meta).toEqual({ region: 'EU', verified: true, verification: 'linkedin', companyName: 'Synthetic Firm', firmId });
    await pool.query('UPDATE recruiters SET verified_at = NULL WHERE public_slug = $1', [SLUG]);
    expect((await publicRecruiterProfile(SLUG))?.meta).toEqual({ region: 'EU', verified: false, verification: null, companyName: 'Synthetic Firm', firmId });
  });

  // Inserts an ownership claim directly, the way a decided registration leaves it:
  // approve sets profile_claims.verified_at and recruiters.verified_at together
  // (see decideClaim), and identityProvider decides whether the badge reads as a
  // LinkedIn identity or the moderator's judgment alone.
  async function approvedClaim(recruiter: number, identityProvider: string | null) {
    await pool.query(`INSERT INTO profile_claims (user_id, recruiter_id, verification_method, identity_provider, verified_at, created_at, updated_at)
      VALUES ($1, $2, 'li', $3, now(), now(), now())`, [candidates[0].userId, recruiter, identityProvider]);
    await pool.query('UPDATE recruiters SET verified_at = now() WHERE id = $1', [recruiter]);
  }

  it('labels the verification badge from the claim evidence, not just verified_at', async () => {
    const rid = await recruiterId();
    // A current approved claim with a LinkedIn identity provider wins outright.
    await approvedClaim(rid, 'linkedin');
    expect((await publicRecruiterProfile(SLUG))?.meta).toMatchObject({ verified: true, verification: 'linkedin' });
    // ...on the directory card too; firm rollup cards carry no verification badge.
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).toMatchObject({ verified: true, verification: 'linkedin' });
    expect((await directoryEntries()).entries.find(entry => entry.kind === 'firm')).toMatchObject({ verified: true, verification: null });

    // An approved claim with no identity provider rests on the moderator alone.
    await pool.query('DELETE FROM profile_claims');
    await pool.query('UPDATE recruiters SET verified_at = NULL WHERE id = $1', [rid]);
    await approvedClaim(rid, null);
    expect((await publicRecruiterProfile(SLUG))?.meta).toMatchObject({ verified: true, verification: 'moderator' });
    expect((await directoryEntries()).entries.find(entry => entry.key === SLUG)).toMatchObject({ verification: 'moderator' });

    // A revoked claim leaves the listing unverified even though approve set the
    // legacy verified_at marker alongside it (the marker is written by
    // decideClaim too, so with a claim row present it is not independent
    // evidence). With neither, unverified.
    await pool.query('DELETE FROM profile_claims');
    await pool.query('UPDATE recruiters SET verified_at = NULL WHERE id = $1', [rid]);
    await pool.query(`INSERT INTO profile_claims (user_id, recruiter_id, verification_method, identity_provider, revoked_at, created_at, updated_at)
      VALUES ($1, $2, 'li', NULL, now(), now(), now())`, [candidates[0].userId, rid]);
    expect((await publicRecruiterProfile(SLUG))?.meta).toMatchObject({ verified: false, verification: null });
    await pool.query('UPDATE recruiters SET verified_at = now() WHERE id = $1', [rid]);
    // The stale marker alone must not flip the flag either (RR-33): verified
    // follows the same active evidence as the badge, and with a claim row
    // present the marker is not independent evidence.
    expect((await publicRecruiterProfile(SLUG))?.meta).toMatchObject({ verified: false, verification: null });
  });
});

// A two-firm, multi-region fixture for the joined filters and pagination:
// the default Synthetic Name (EU, Synthetic Firm) plus an independent US
// recruiter, a US enterprise firm and 30 batch recruiters.
async function seedDirectory() {
  await pool.query(`UPDATE companies SET region = 'EU', size_bucket = 'Small company' WHERE id = $1`, [firmId]);
  await pool.query(`UPDATE recruiters SET region = 'EU', company_id = $1 WHERE public_slug = $2`, [firmId, SLUG]);
  await insertRecruiter({ name: 'Independent Recruiter', slug: 'indep001', region: 'US' });
  const enterpriseId = await insertCompany('Enterprise Partners');
  await pool.query(`UPDATE companies SET region = 'US', size_bucket = 'Enterprise' WHERE id = $1`, [enterpriseId]);
  for (let n = 1; n <= 30; n += 1)
    await insertRecruiter({ name: `Batch Recruiter ${String(n).padStart(2, '0')}`, slug: `batch${String(n).padStart(2, '0')}`, region: 'US' });
  return enterpriseId;
}

// Collects `kind:key` strings for a filter across every page of results, so
// filter assertions cover the whole result set and exercise pagination.
async function allKeys(filters: Parameters<typeof directoryEntries>[0]) {
  const all: string[] = [];
  for (let page = 1;; page += 1) {
    const result = await directoryEntries(filters, page);
    all.push(...result.entries.map(entry => `${entry.kind}:${entry.key}`));
    if (page * 24 >= result.total) return all.sort();
  }
}

describe('directory joined filters and pagination', () => {
  it('narrows by kind, region, company and firm size, and carries identity fields', async () => {
    await seedDirectory();
    expect(await allKeys({ q: '', kind: 'firm', region: '', company: '', size: '' })).toEqual([`firm:${firmId}`, 'firm:2']);
    expect(await allKeys({ q: '', kind: 'recruiter', region: '', company: '', size: '' })).toHaveLength(32);

    // Region matches the recruiter's own region and the firm's own region; region
    // and size match exactly (case-insensitively), like the facet selects do.
    expect(await allKeys({ q: '', kind: '', region: 'eu', company: '', size: '' })).toEqual([`firm:${firmId}`, `recruiter:${SLUG}`]);
    // A NUL byte is stripped before it can reach Postgres, which rejects 0x00.
    expect(await allKeys({ q: '', kind: '', region: 'EU\u0000', company: '', size: '' })).toEqual([`firm:${firmId}`, `recruiter:${SLUG}`]);
    // Company matches the recruiter's firm and the firm's own name.
    expect(await allKeys({ q: '', kind: '', region: '', company: 'synthetic', size: '' })).toEqual([`firm:${firmId}`, `recruiter:${SLUG}`]);
    expect(await allKeys({ q: '', kind: '', region: '', company: 'enterprise', size: '' })).toEqual(['firm:2']);
    // Firm size matches the firm and the recruiter's company, case-insensitively.
    expect(await allKeys({ q: '', kind: '', region: '', company: '', size: 'small company' })).toEqual([`firm:${firmId}`, `recruiter:${SLUG}`]);
    // Partial facet values no longer match anything, now that region and size are exact.
    expect(await allKeys({ q: '', kind: '', region: 'E', company: '', size: '' })).toEqual([]);
    expect(await allKeys({ q: '', kind: '', region: '', company: '', size: 'company' })).toEqual([]);

    // The filtered entries expose the same identity fields the cards render.
    const filtered = (await directoryEntries({ q: '', kind: '', region: 'eu', company: '', size: '' })).entries;
    expect(filtered.find(entry => entry.key === SLUG)).toMatchObject({ region: 'EU', size: 'Small company', verified: false });
    expect(filtered.find(entry => entry.kind === 'firm')).toMatchObject({ region: 'EU', size: 'Small company' });
  });

  it('combines filters and keeps every result matching all of them', async () => {
    await seedDirectory();
    expect(await allKeys({ q: 'synthetic', kind: 'firm', region: 'eu', company: '', size: '' })).toEqual([`firm:${firmId}`]);
    expect(await allKeys({ q: 'synthetic', kind: 'recruiter', region: 'us', company: '', size: '' })).toEqual([]);
    expect(await allKeys({ q: 'batch', kind: '', region: 'us', company: '', size: '' })).toHaveLength(30);
    expect(await allKeys({ q: 'batch recruiter', kind: '', region: '', company: '', size: 'enterprise' })).toEqual([]);
  });

  it('treats LIKE wildcards literally in name search', async () => {
    await insertRecruiter({ name: 'Bob 100% Real', slug: 'bob100' });
    // '%%' is two literal percent characters, not a match-anything pattern:
    // the directory matches by position(), never LIKE.
    expect(await allKeys({ q: '%%', kind: '', region: '', company: '', size: '' })).toEqual([]);
    // A percent sign inside a real name matches as itself.
    expect(await allKeys({ q: '100%', kind: '', region: '', company: '', size: '' })).toEqual(['recruiter:bob100']);
    // So does a partial query ending in the same character.
    expect(await allKeys({ q: 'bob 100%', kind: '', region: '', company: '', size: '' })).toEqual(['recruiter:bob100']);
  });

  it('paginates the directory without overlap, honoring filters and bounds', async () => {
    await seedDirectory();
    const first = await directoryEntries();
    const second = await directoryEntries({ q: '', kind: '', region: '', company: '', size: '' }, 2);
    expect(first).toMatchObject({ page: 1, pageSize: 24, total: 34 });
    expect(first.entries).toHaveLength(24);
    expect(second).toMatchObject({ page: 2, total: 34 });
    expect(second.entries).toHaveLength(10);

    const firstKeys = new Set(first.entries.map(entry => `${entry.kind}:${entry.key}`));
    for (const entry of second.entries)
      expect(firstKeys, 'page 2 must not repeat page 1').not.toContain(`${entry.kind}:${entry.key}`);
    expect(first.entries.length + second.entries.length).toBe(34);

    // Filters paginate their own result set.
    const recruitersPage2 = await directoryEntries({ q: '', kind: 'recruiter', region: '', company: '', size: '' }, 2);
    expect(recruitersPage2).toMatchObject({ total: 32 });
    expect(recruitersPage2.entries).toHaveLength(8);

    // Out-of-range and garbage pages stay safe: page 0 and non-numbers read as 1, far pages are empty.
    expect((await directoryEntries({ q: '', kind: '', region: '', company: '', size: '' }, 0)).page).toBe(1);
    expect((await directoryEntries({ q: '', kind: '', region: '', company: '', size: '' }, 'garbage' as unknown as number)).page).toBe(1);
    const far = await directoryEntries({ q: '', kind: '', region: '', company: '', size: '' }, 999);
    expect(far).toMatchObject({ entries: [], total: 34 });
  });

  it('never lets a filter or page surface a below-threshold aggregate', async () => {
    await approveFirst('recruiter', 4);
    await seedDirectory();
    const belowThreshold = await directoryEntries({ q: '', kind: 'recruiter', region: 'eu', company: 'synthetic', size: 'Small company' }, 1);
    expect(belowThreshold.total).toBe(1);
    expect(belowThreshold.entries[0]).not.toHaveProperty('average');
    expect(belowThreshold.entries[0]).not.toHaveProperty('count');

    const fifth = await submit(candidates[4], await recruiterId(), score(4));
    await moderate(moderator, fifth, 'approve');
    const atThreshold = await directoryEntries({ q: '', kind: 'recruiter', region: 'eu', company: 'synthetic', size: 'Small company' }, 1);
    expect(atThreshold.entries[0]).toMatchObject({ average: 4, count: 5 });
  });

  it('normalizes raw request params once for both surfaces', async () => {
    expect(normalizeDirectoryFilters({ q: '  spaced  ', kind: 'moderator', region: ['EU', 'US'], company: undefined, size: '', page: '-3' }))
      .toEqual({ filters: { q: 'spaced', kind: '', region: 'EU', company: '', size: '' }, page: 1 });
    expect(normalizeDirectoryFilters({ kind: 'firm', page: '2' }))
      .toEqual({ filters: { q: '', kind: 'firm', region: '', company: '', size: '' }, page: 2 });
    // NUL bytes are stripped everywhere, not trimmed into a Postgres error.
    expect(normalizeDirectoryFilters({ q: 'bad\u0000name', region: 'EU\u0000' }))
      .toEqual({ filters: { q: 'badname', kind: '', region: 'EU', company: '', size: '' }, page: 1 });
    const long = 'x'.repeat(300);
    expect(normalizeDirectoryFilters({ q: long }).filters.q).toHaveLength(100);
  });

  it('derives filter options from the data itself', async () => {
    await seedDirectory();
    expect(await directoryFacets()).toEqual({ regions: ['EU', 'US'], sizes: ['Enterprise', 'Small company'] });
  });

  it('serves the same filtered, paginated, thresholded data over the JSON API', async () => {
    await seedDirectory();
    await approveFirst('recruiter', 5);
    const response = await directoryApi(new Request('http://test.local/api/directory?kind=recruiter&region=eu&company=synthetic&page=1'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body).toMatchObject({ page: 1, pageSize: 24, total: 1 });
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({ kind: 'recruiter', key: SLUG, average: 4, count: 5 });

    const page2 = await (await directoryApi(new Request('http://test.local/api/directory?page=2'))).json();
    expect(page2).toMatchObject({ page: 2, total: 34 });
    expect(page2.entries).toHaveLength(10);

    // A NUL byte in any param is stripped instead of failing with a 500.
    const nul = await directoryApi(new Request('http://test.local/api/directory?region=%00&q=%00x'));
    expect(nul.status).toBe(200);
    expect(await nul.json()).toMatchObject({ page: 1, total: 0, entries: [] });

    // Repeated params keep the FIRST value, matching the HTML page.
    const repeated = await (await directoryApi(new Request('http://test.local/api/directory?page=1&page=3'))).json();
    expect(repeated).toMatchObject({ page: 1, total: 34 });
    expect(repeated.entries).toEqual((await (await directoryApi(new Request('http://test.local/api/directory?page=1'))).json()).entries);
  });
});

describe('directory hrefs', () => {
  it('drops the page param on page 1 so redirects and Previous links stay clean', () => {
    expect(directoryHref()).toBe('/');
    expect(directoryHref({}, 1)).toBe('/');
    expect(directoryHref({}, 2)).toBe('/?page=2');
    expect(directoryHref({ region: 'EU' }, 1)).toBe('/?region=EU');
    expect(directoryHref({ region: 'EU' }, 3)).toBe('/?region=EU&page=3');
    expect(directoryHref({ kind: 'firm', size: 'Enterprise' }, 5)).toBe('/?kind=firm&size=Enterprise&page=5');
  });

  it('normalizes and URL-encodes filters like the surfaces do', () => {
    expect(directoryHref({ region: ' E ' }, 2)).toBe('/?region=E&page=2');
    expect(directoryHref({ q: 'a & b' }, 1)).toBe('/?q=a+%26+b');
    expect(directoryHref({ region: 'EU\u0000' }, 2)).toBe('/?region=EU&page=2');
  });

  it('never emits page=1', () => {
    for (const page of [1, 0, -3, Number.NaN]) {
      // Anything that resolves to page 1 keeps the filters and drops the param.
      expect(directoryHref({ region: 'EU' }, page)).toBe('/?region=EU');
      expect(directoryHref({ kind: 'firm' }, page)).toBe('/?kind=firm');
    }
  });
});

describe('the firm-name filter and its empty state (RR-10)', () => {
  it('returns zero results for a person’s name, and suggests the same text as a name search', async () => {
    await insertRecruiter({ name: 'Alexis Rivera', slug: 'alexis-rivera' });
    // The firm filter matches only company names: a person's name in it finds nothing.
    const companyFilter = await directoryEntries({ company: 'alexis' });
    expect(companyFilter.total).toBe(0);
    expect(companyFilter.entries).toEqual([]);
    // The empty state suggests that text as a name search — which does find her.
    expect(firmFilterSuggestion({ company: 'alexis' })).toEqual({ href: '/?q=alexis', name: 'alexis' });
    const nameSearch = await directoryEntries({ q: 'alexis' });
    expect(nameSearch.total).toBe(1);
    expect(nameSearch.entries[0]).toMatchObject({ kind: 'recruiter', name: 'Alexis Rivera' });
    // No firm filter, or a name search already present: nothing to suggest.
    expect(firmFilterSuggestion({})).toBeNull();
    expect(firmFilterSuggestion({ company: 'alexis', q: 'alex' })).toBeNull();
    // Other filters ride along on the suggested name search.
    expect(firmFilterSuggestion({ company: 'alexis', region: 'EU' })).toEqual({ href: '/?q=alexis&region=EU', name: 'alexis' });
  });
});

describe('firm rollup aggregates in the directory (RR-10)', () => {
  it('publishes a firm card from its recruiters\u2019 reviews, with count and average matching the store', async () => {
    const rollupFirm = await insertCompany('Rollup Firm');
    const recruiters = [
      await insertRecruiter({ name: 'Rollup One', slug: 'rollup-one', companyId: rollupFirm }),
      await insertRecruiter({ name: 'Rollup Two', slug: 'rollup-two', companyId: rollupFirm }),
      await insertRecruiter({ name: 'Rollup Three', slug: 'rollup-three', companyId: rollupFirm }),
    ];
    // Five distinct contributors review each recruiter; the firm itself gets no direct review.
    for (const recruiter of recruiters)
      for (const candidate of candidates.slice(0, 5)) {
        const id = await submit(candidate, recruiter, score(4));
        await moderate(moderator, id, 'approve');
      }
    const firms = await directoryEntries({ kind: 'firm' });
    const card = firms.entries.find(entry => entry.name === 'Rollup Firm');
    expect(card).toBeDefined();
    // The same five people stand behind all fifteen rows, so every surface counts
    // them once — never the rows (RR-29 owner decision).
    expect(card).toMatchObject({ kind: 'firm', average: 4, count: 5 });
    // The firm profile and JSON surfaces agree with the directory card.
    const profile = await publicFirmProfile(rollupFirm);
    expect(profile).toMatchObject({ average: 4, count: 5 });
    expect(await publicJson('firm', rollupFirm)).toMatchObject({ average: 4, count: 5 });
  });

  it('never publishes a firm rollup from fewer than five distinct contributors, however many reviews', async () => {
    const sparseFirm = await insertCompany('Sparse Firm');
    const recruiters = [
      await insertRecruiter({ name: 'Sparse One', slug: 'sparse-one', companyId: sparseFirm }),
      await insertRecruiter({ name: 'Sparse Two', slug: 'sparse-two', companyId: sparseFirm }),
      await insertRecruiter({ name: 'Sparse Three', slug: 'sparse-three', companyId: sparseFirm }),
    ];
    // The same two contributors review all three recruiters: six review rows, two contributors.
    for (const recruiter of recruiters)
      for (const candidate of candidates.slice(0, 2)) {
        const id = await submit(candidate, recruiter, score(5));
        await moderate(moderator, id, 'approve');
      }
    const firms = await directoryEntries({ kind: 'firm' });
    const card = firms.entries.find(entry => entry.name === 'Sparse Firm');
    expect(card).toBeDefined();               // the firm is listed...
    expect(card!.average).toBeUndefined();    // ...but its rollup stays private
    expect(card!.count).toBeUndefined();
    expect(await publicFirmProfile(sparseFirm)).not.toHaveProperty('average');
  });
});

describe('robots.txt', () => {
  const PRIVATE = ['/moderate', '/api', '/signin', '/register', '/submit', '/feedback'];
  const PUBLIC = ['/', '/recruiter', '/firm', '/methodology'];

  // Next types the rule group as `T | T[] | undefined` at every field; flatten it.
  function rules() {
    const r = robots();
    const rule = Array.isArray(r.rules) ? r.rules[0] : r.rules;
    if (!rule) throw new Error('robots.txt must define one rule group');
    const list = (value: string | string[] | undefined) => (Array.isArray(value) ? value : value ? [value] : []);
    return {
      userAgent: Array.isArray(rule.userAgent) ? rule.userAgent[0] : rule.userAgent,
      allow: list(rule.allow),
      disallow: list(rule.disallow),
      sitemap: r.sitemap,
    };
  }

  it('allows only the public surfaces', () => {
    const rule = rules();
    expect(rule.userAgent).toBe('*');
    expect(rule.allow).toEqual(PUBLIC);
  });

  it('resolves every route by robots precedence: public to Allow, private to Disallow', () => {
    const { allow, disallow } = rules();
    const resolve = (path: string) => {
      // Longest matching rule wins; '/' matches everything.
      const matching = [
        ...allow.map(entry => ({ entry, allowed: true })),
        ...disallow.map(entry => ({ entry, allowed: false })),
      ].filter(({ entry }) => entry === '/' || path.startsWith(entry));
      return matching.sort((a, b) => b.entry.length - a.entry.length)[0];
    };
    for (const path of PRIVATE) {
      expect(resolve(path)?.allowed, `${path} must resolve to Disallow`).toBe(false);
      expect(allow).not.toContain(path);
    }
    for (const path of PUBLIC) expect(resolve(path)?.allowed, `${path} must resolve to Allow`).toBe(true);
  });

  it('points at the sitemap on the configured origin, never a hard-coded host', () => {
    // The suite runs with no RR20_PREVIEW_ORIGIN, so origin is the localhost
    // fallback: this pins the fallback case. The next test pins that a
    // configured origin wins, which is what rules out a baked-in host.
    expect(rules().sitemap).toBe(`${origin}/sitemap.xml`);
    expect(rules().sitemap).not.toContain('onrender.com');
  });

  it('builds the sitemap URL from RR20_PREVIEW_ORIGIN, not a baked-in host', async () => {
    // `origin` is a module-level constant read at import time, so prove the app
    // honors the configured origin by re-importing the route with it set: a
    // hard-coded sitemap host (the localhost fallback included) fails here.
    const saved = process.env.RR20_PREVIEW_ORIGIN;
    process.env.RR20_PREVIEW_ORIGIN = 'https://configured-origin.example';
    try {
      vi.resetModules();
      const fresh = (await import('./app/robots')).default;
      expect(fresh().sitemap).toBe('https://configured-origin.example/sitemap.xml');
    } finally {
      if (saved === undefined) delete process.env.RR20_PREVIEW_ORIGIN;
      else process.env.RR20_PREVIEW_ORIGIN = saved;
      vi.resetModules();
    }
  });
});

// RR-29: the Profile Context card and the shared listing picker read through the
// same thresholded store as every public surface, so their helpers get the same
// treatment: a below-threshold firm shares its name and nothing else, the firm's
// roster lists only public listings and only published scores, and the row
// splitter is pure.
describe('profile context and listing options (RR-29)', () => {
  it('names a below-threshold firm without its score', async () => {
    await approveFirst('firm', 4);
    expect(await firmContext(firmId)).toEqual({ type: 'firm', firmId, name: 'Synthetic Firm' });
  });

  it('carries the firm score only once the store publishes it', async () => {
    await approveFirst('firm', 5);
    expect(await firmContext(firmId)).toEqual({ type: 'firm', firmId, name: 'Synthetic Firm', average: 5, count: 5 });
  });

  it('returns null for a firm that does not exist', async () => {
    expect(await firmContext(firmId + 1000)).toBeNull();
  });

  it('lists only this firm\'s listed recruiters, ordered by name', async () => {
    await insertRecruiter({ name: 'On The Books', slug: 'on-the-books', companyId: firmId });
    await insertRecruiter({ name: 'Also Listed', slug: 'also-listed', companyId: firmId });
    // A listed recruiter at another firm never reaches this firm's roster.
    await insertRecruiter({ name: 'Elsewhere', slug: 'elsewhere', companyId: await insertCompany('Other Firm') });
    // (An unlisted recruiter cannot exist here: the schema keeps public_slug NOT NULL,
    // and rosterContext keeps the same public_slug guard every other surface uses.)
    expect(await rosterContext(firmId)).toEqual({ type: 'roster', total: 2, recruiters: [
      { slug: 'also-listed', name: 'Also Listed' },
      { slug: 'on-the-books', name: 'On The Books' },
    ] });
  });

  it('carries a published score only for the roster rows the store publishes', async () => {
    await insertRecruiter({ name: 'Quiet One', slug: 'quiet-one', companyId: firmId });
    await insertRecruiter({ name: 'Rated One', slug: 'rated-one', companyId: firmId });
    // Five distinct approved contributors rate 'rated-one'; 'quiet-one' stays quiet.
    const { rows } = await pool.query('SELECT id::int AS id FROM recruiters WHERE public_slug = $1', ['rated-one']);
    const ratedId = Number(rows[0].id);
    const ids: number[] = [];
    for (const candidate of candidates.slice(0, 5)) ids.push(await submit(candidate, ratedId, score(4)));
    for (const id of ids) await moderate(moderator, id, 'approve');
    expect(await rosterContext(firmId)).toEqual({ type: 'roster', total: 2, recruiters: [
      { slug: 'quiet-one', name: 'Quiet One' },
      { slug: 'rated-one', name: 'Rated One', average: 4, count: 5 },
    ] });
  });

  it('shows each roster entry the score that recruiter\'s own profile shows (4A)', async () => {
    // 4A: the roster now draws its scores from one store-wide aggregate pass
    // instead of one listing query per row, so the pin that matters is equality
    // with the profile — the same numbers, not close ones. Two recruiters at one
    // firm, rated by the same people with varied scores: one publishes (five
    // distinct approved contributors, average 4.2), the other stays below the
    // threshold (four contributors) and shows its name only, here and on its
    // profile alike.
    await insertRecruiter({ name: 'Publishes', slug: 'publishes', companyId: firmId });
    await insertRecruiter({ name: 'Below Threshold', slug: 'below-threshold', companyId: firmId });
    const idFor = async (slug: string) => {
      const { rows } = await pool.query('SELECT id::int AS id FROM recruiters WHERE public_slug = $1', [slug]);
      return Number(rows[0].id);
    };
    const publishesId = await idFor('publishes');
    const belowId = await idFor('below-threshold');
    for (const [index, rating] of [5, 4, 3, 5, 4].entries()) {
      const id = await submit(candidates[index], publishesId, score(rating));
      await moderate(moderator, id, 'approve');
    }
    for (const [index, rating] of [5, 4, 3, 2].entries()) {
      const id = await submit(candidates[index], belowId, score(rating));
      await moderate(moderator, id, 'approve');
    }
    const publishesProfile = await publicRecruiterProfile('publishes');
    const belowProfile = await publicRecruiterProfile('below-threshold');
    // The independent expectations: 21/5 publishes as 4.2 over five people; the
    // four-contributor profile carries no numbers at all.
    expect(publishesProfile?.average).toBeCloseTo(4.2, 10);
    expect(publishesProfile?.count).toBe(5);
    expect('average' in (belowProfile ?? {})).toBe(false);
    expect(await rosterContext(firmId)).toEqual({ type: 'roster', total: 2, recruiters: [
      { slug: 'below-threshold', name: 'Below Threshold' },
      { slug: 'publishes', name: 'Publishes', average: publishesProfile?.average, count: publishesProfile?.count },
    ] });
  });

  it('offers every public recruiter and firm as a pick target', async () => {
    await insertRecruiter({ name: 'Picked One', slug: 'picked-one', companyId: firmId });
    // Ordered by name: "Picked One" < "Synthetic Firm" < "Synthetic Name".
    // Rows stay free of internal ids: they flow into the client picker.
    expect(await listingOptions()).toEqual([
      { kind: 'recruiter', key: 'picked-one', name: 'Picked One' },
      { kind: 'firm', key: String(firmId), name: 'Synthetic Firm' },
      { kind: 'recruiter', key: SLUG, name: 'Synthetic Name' },
    ]);
  });
});

describe('splitPublishedRows (RR-29)', () => {
  const average = (row: { average: number | null }) => row.average;
  const rows = [{ average: 4 }, { average: null }, { average: 5 }, { average: undefined as unknown as null }];

  it('keeps only published rows and flags the hidden rest', () => {
    expect(splitPublishedRows(rows, average)).toEqual({ published: [{ average: 4 }, { average: 5 }], hasHidden: true });
  });

  it('stays calm when every row publishes', () => {
    expect(splitPublishedRows([{ average: 1 }, { average: 2 }], average)).toEqual({ published: [{ average: 1 }, { average: 2 }], hasHidden: false });
  });

  it('renders nothing and hides nothing on an empty set', () => {
    expect(splitPublishedRows([], average)).toEqual({ published: [], hasHidden: false });
  });
});

describe('profile subtitle (RR-32)', () => {
  it('names the firm a recruiter belongs to, region appended when present', () => {
    expect(profileSubtitle('Recruiter', { region: 'APAC', companyName: '5L Labs', firmId: 16 })).toBe('Recruiter at 5L Labs · APAC');
    expect(profileSubtitle('Recruiter', { companyName: '5L Labs', firmId: 16 })).toBe('Recruiter at 5L Labs');
  });

  it('says independent only when there is no firm', () => {
    expect(profileSubtitle('Recruiter', { region: 'APAC' })).toBe('Independent recruiter · APAC');
    expect(profileSubtitle('Recruiter')).toBe('Independent recruiter');
  });

  it('never claims a firm from a name alone: the id must be present too', () => {
    expect(profileSubtitle('Recruiter', { companyName: '5L Labs' })).toBe('Independent recruiter');
  });

  it('keeps the firm subtitle exactly as it was', () => {
    expect(profileSubtitle('Firm', { region: 'APAC' })).toBe('Recruiting firm · Fictional listing · APAC');
    expect(profileSubtitle('Firm')).toBe('Recruiting firm · Fictional listing');
  });
});
