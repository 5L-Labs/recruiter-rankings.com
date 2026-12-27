import pool from '../src/lib/db';
import { eligibleAggregates, anonymousListing, anonymousFirmListing, publishedTopTraits, type TargetAggregate, type TopTrait } from '../reviews/reviews';

// Every public surface goes through these functions so the five-distinct-approved-contributor
// threshold is applied everywhere: directory, profile, firm page, sitemap and JSON.
// The store's listing()/eligibleAggregates() already hide aggregates below the threshold;
// this layer only adds identity metadata (region, firm, verified) for display.

export type DirectoryEntry = {
  kind: 'recruiter' | 'firm';
  key: string;                 // recruiter slug or firm id as text
  name: string;
  subtitle: string;            // company for recruiters, 'Recruiting firm' for firms
  region?: string;             // recruiter's region, or the firm's own region
  size?: string;               // the firm's size bucket (the recruiter's company, or the firm itself)
  verified: boolean;           // active evidence of ownership — same basis as the badge (see VERIFICATION_BASIS)
  // How that approval was obtained (RR-15 follow-up): 'linkedin' — the current
  // approved claim came through a real Clerk sign-in (LinkedIn identity), or the
  // listing predates claims entirely and only the legacy LinkedIn-verified
  // import marker stands; 'moderator' — the current approved claim carries no
  // identity provider, so it rests on the moderator's judgment alone;
  // null — not verified. See VERIFICATION_BASIS below.
  verification: 'linkedin' | 'moderator' | null;
  average?: number;           // present only when the threshold is met
  count?: number;
  // RR-28: the strongest category that publishes on its own, shown as the card's
  // human signal ("Strong on …"). Present only for recruiters with an average.
  topTrait?: TopTrait;
};

// The verification badge basis. Both queries below alias recruiters as r. A
// verified, non-revoked claim supersedes everything (it is how ownership is
// actually established); within claims the identity provider decides the label.
// The legacy marker (recruiters.verified_at) speaks only for listings the
// claims system has never seen: decideClaim('approve') writes that marker too,
// so once any claim row exists it is no longer independent evidence — a
// rejected or DB-level-revoked claim leaves the listing unverified rather than
// upgrading it back to the LinkedIn label (audit finding). With neither the
// listing is simply unverified. The `verified` boolean is derived from this
// same basis (RR-33), so a stale legacy marker can never mark a listing
// verified on its own — the flag and the badge can never disagree.
const VERIFICATION_BASIS = `CASE
  WHEN EXISTS (SELECT 1 FROM profile_claims pc
    WHERE pc.recruiter_id = r.id AND pc.verified_at IS NOT NULL AND pc.revoked_at IS NULL
      AND pc.identity_provider = 'linkedin') THEN 'linkedin'
  WHEN EXISTS (SELECT 1 FROM profile_claims pc
    WHERE pc.recruiter_id = r.id AND pc.verified_at IS NOT NULL AND pc.revoked_at IS NULL) THEN 'moderator'
  WHEN r.verified_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM profile_claims pc WHERE pc.recruiter_id = r.id) THEN 'linkedin'
  ELSE NULL END`;

// Joined directory filters, matching the legacy directories: name search for
// both kinds, kind selection, company name, region and firm size bucket.
// q and company match as case-insensitive substrings; region and size match
// exactly (case-insensitively), because the form offers exact facet values.
export type DirectoryFilters = {
  q?: string;
  kind?: '' | 'recruiter' | 'firm';
  region?: string;
  company?: string;
  size?: string;
};
type NormalizedFilters = Required<DirectoryFilters>;

export const DIRECTORY_PAGE_SIZE = 24;

export type DirectoryPage = {
  entries: DirectoryEntry[];
  page: number;
  pageSize: number;
  total: number;               // matching rows across all pages
};

// One boundary: both the HTML page and the JSON API normalize raw request
// params here, and directoryEntries() normalizes its own arguments the same way.
export function normalizeDirectoryFilters(raw: Record<string, unknown>): { filters: NormalizedFilters; page: number } {
  const text = (value: unknown, max: number): string => {
    // Strip NUL bytes: Postgres rejects 0x00 in text, so a raw %00 in any
    // param would otherwise turn into a 500 on both surfaces.
    const s = (Array.isArray(value) ? String(value[0] ?? '') : typeof value === 'string' ? value : '').replace(/\0/g, '');
    return s.trim().slice(0, max);
  };
  const kindRaw = text(raw.kind, 10);
  const pageRaw = Number.parseInt(Array.isArray(raw.page) ? String(raw.page[0]) : String(raw.page ?? '1'), 10);
  return {
    filters: {
      q: text(raw.q, 100),
      kind: kindRaw === 'recruiter' || kindRaw === 'firm' ? kindRaw : '',
      region: text(raw.region, 60),
      company: text(raw.company, 100),
      size: text(raw.size, 60),
    },
    page: Math.min(1000, Math.max(1, Number.isFinite(pageRaw) ? pageRaw : 1)),
  };
}

// Canonical href for the directory with these filters and page. Page 1 drops
// the page param entirely, so Previous links and out-of-range redirects on
// single-page results never carry a redundant page=1.
export function directoryHref(raw: DirectoryFilters = {}, page = 1): string {
  const { filters: f, page: pageNo } = normalizeDirectoryFilters({ ...raw, page });
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(f))
    if (value) qs.set(key, value);
  if (pageNo > 1) qs.set('page', String(pageNo));
  return `/${qs.size ? `?${qs.toString()}` : ''}`;
}

// The firm-name filter matches only companies, so a person's name in it returns zero
// results. When that is the whole query, suggest the same text as a name search; the
// directory page renders the link in its empty state.
export function firmFilterSuggestion(filters: DirectoryFilters): { href: string; name: string } | null {
  const { filters: f } = normalizeDirectoryFilters(filters);
  if (!f.company || f.q) return null;
  return { href: directoryHref({ ...f, q: f.company, company: '' }), name: f.company };
}

export async function directoryEntries(filters: DirectoryFilters = {}, page = 1): Promise<DirectoryPage> {
  const { filters: f, page: pageNo } = normalizeDirectoryFilters({ ...filters, page });
  const [aggregateList, traits] = await Promise.all([eligibleAggregates(), publishedTopTraits()]);
  const aggregates = new Map<string, TargetAggregate>([]);
  for (const aggregate of aggregateList)
    aggregates.set(`${aggregate.kind}:${aggregate.id}`, aggregate);
  const matched = `SELECT 'recruiter' AS kind, r.public_slug AS key, r.name, COALESCE(c.name, 'Independent recruiter') AS subtitle,
      r.region, c.size_bucket AS size, (${VERIFICATION_BASIS}) IS NOT NULL AS verified, r.id::int AS id,
      ${VERIFICATION_BASIS} AS verification
    FROM recruiters r LEFT JOIN companies c ON c.id = r.company_id
    WHERE r.public_slug IS NOT NULL
      AND position(lower($1) in lower(r.name)) > 0
      AND ($2 = '' OR position(lower($2) in lower(COALESCE(c.name, ''))) > 0)
      AND ($3 = '' OR lower(COALESCE(r.region, '')) = lower($3))
      AND ($4 = '' OR lower(COALESCE(c.size_bucket, '')) = lower($4))
      AND $5 IN ('', 'recruiter')
    UNION ALL
    SELECT 'firm' AS kind, c.id::text AS key, c.name, 'Recruiting firm', c.region, c.size_bucket, true, c.id::int, NULL
    FROM companies c
    WHERE position(lower($1) in lower(c.name)) > 0
      AND ($2 = '' OR position(lower($2) in lower(c.name)) > 0)
      AND ($3 = '' OR lower(COALESCE(c.region, '')) = lower($3))
      AND ($4 = '' OR lower(COALESCE(c.size_bucket, '')) = lower($4))
      AND $5 IN ('', 'firm')`;
  const args = [f.q, f.company, f.region, f.size, f.kind];
  // One query returns the page and its window total in the same pass. A windowed
  // COUNT over an empty result is simply absent, so an empty page — no matches at
  // all, or a page past the last — falls back to the count query alone; that keeps
  // the true total on every page, including the ones with no rows to carry it.
  const { rows } = await pool.query(
    `SELECT *, COUNT(*) OVER ()::int AS total FROM (${matched}) matched ORDER BY name, kind LIMIT $6 OFFSET $7`,
    [...args, DIRECTORY_PAGE_SIZE, (pageNo - 1) * DIRECTORY_PAGE_SIZE]);
  let total = Number(rows[0]?.total ?? 0);
  if (!rows.length) {
    const count = await pool.query(`SELECT COUNT(*)::int AS total FROM (${matched}) matched`, args);
    total = Number(count.rows[0].total);
  }
  return {
    entries: rows.map((row: Record<string, unknown>) => {
      const aggregate = aggregates.get(`${row.kind}:${row.id}`);
      // The chip rides only on a published aggregate and only when a category
      // publishes on its own, so a sub-threshold card carries no trait at all.
      const trait = row.kind === 'recruiter' && aggregate ? traits.get(Number(row.id)) : undefined;
      return {
        kind: row.kind as DirectoryEntry['kind'],
        key: String(row.key),
        name: String(row.name),
        subtitle: String(row.subtitle),
        ...(row.region ? { region: String(row.region) } : {}),
        ...(row.size ? { size: String(row.size) } : {}),
        verified: Boolean(row.verified),
        verification: (row.verification as DirectoryEntry['verification']) ?? null,
        ...(aggregate ? { average: aggregate.average, count: aggregate.count } : {}),
        ...(trait ? { topTrait: trait } : {}),
      };
    }),
    page: pageNo,
    pageSize: DIRECTORY_PAGE_SIZE,
    total,
  };
}

// Filter options for the directory form, derived from the data itself.
export async function directoryFacets(): Promise<{ regions: string[]; sizes: string[] }> {
  const regions = await pool.query(`SELECT DISTINCT region FROM (
      SELECT region FROM recruiters WHERE public_slug IS NOT NULL
      UNION SELECT region FROM companies) t
    WHERE region IS NOT NULL AND region <> '' ORDER BY 1`);
  const sizes = await pool.query(`SELECT DISTINCT size_bucket FROM companies
    WHERE size_bucket IS NOT NULL AND size_bucket <> '' ORDER BY 1`);
  return {
    regions: regions.rows.map((row: Record<string, unknown>) => String(row.region)),
    sizes: sizes.rows.map((row: Record<string, unknown>) => String(row.size_bucket)),
  };
}

export type ProfileMeta = {
  region?: string;
  verified: boolean;
  // The verification badge basis (RR-15 follow-up): see VERIFICATION_BASIS above —
  // 'linkedin', 'moderator' (approved without a linked identity provider), or null.
  verification: 'linkedin' | 'moderator' | null;
  companyName?: string;
  firmId?: number;
};
async function recruiterMeta(slug: string): Promise<ProfileMeta | null> {
  const { rows } = await pool.query(`SELECT r.region, (${VERIFICATION_BASIS}) IS NOT NULL AS verified,
      ${VERIFICATION_BASIS} AS verification, c.name AS company_name, c.id::int AS firm_id
    FROM recruiters r LEFT JOIN companies c ON c.id = r.company_id WHERE r.public_slug = $1`, [slug]);
  if (!rows[0]) return null;
  const row = rows[0] as Record<string, unknown>;
  return { region: row.region ? String(row.region) : undefined, verified: Boolean(row.verified),
    verification: (row.verification as ProfileMeta['verification']) ?? null,
    companyName: row.company_name ? String(row.company_name) : undefined, firmId: row.firm_id ? Number(row.firm_id) : undefined };
}

// The JSON payload shares the store's thresholded output, plus identity metadata.
export type PublicProfile = {
  slug?: string;                 // recruiters
  id?: number;                    // firms
  displayName: string;
  count?: number;                 // present only when the threshold is met
  average?: number;
  // Every category on the list, null where below the five-distinct-contributor threshold.
  dimensions?: Record<string, number | null>;
  meta?: ProfileMeta;
};
export async function publicRecruiterProfile(slug: string): Promise<PublicProfile | null> {
  // The listing and the identity metadata are independent queries; run them together
  // so a profile page fetches both in one round trip, not two in sequence.
  const [profile, meta] = await Promise.all([anonymousListing(slug), recruiterMeta(slug)]);
  if (!profile) return null;
  return { ...profile, meta: meta ?? undefined };
}

export async function publicFirmProfile(id: number): Promise<PublicProfile | null> {
  const profile = await anonymousFirmListing(id);
  return profile;
}

// JSON surfaces mirror the HTML exactly: identity always, aggregates only past the threshold.
export async function publicJson(kind: 'recruiter' | 'firm', identifier: string | number) {
  return kind === 'recruiter' ? publicRecruiterProfile(String(identifier)) : publicFirmProfile(Number(identifier));
}

export async function sitemapEntries(): Promise<{ kind: 'recruiter' | 'firm'; key: string }[]> {
  // The sitemap lists public profile pages; aggregates stay thresholded by the store.
  const { rows } = await pool.query(`SELECT 'recruiter' AS kind, public_slug AS key FROM recruiters WHERE public_slug IS NOT NULL
    UNION ALL SELECT 'firm' AS kind, id::text AS key FROM companies ORDER BY key LIMIT 5000`);
  return rows.map((row: Record<string, unknown>) => ({ kind: row.kind as 'recruiter' | 'firm', key: String(row.key) }));
}

// RR-29 Profile Context. One shape feeds both card kinds: a recruiter's card
// names their firm (with the firm's own published score, never a hidden one);
// a firm's card lists the recruiters published under it, each with its own
// published score. The note copy lives in the profile view.
export type RosterEntry = { slug: string; name: string; average?: number; count?: number };
export type ProfileContext =
  | { type: 'firm'; firmId: number; name: string; average?: number; count?: number }
  | { type: 'roster'; recruiters: RosterEntry[]; total: number };

// The firm behind a recruiter profile: its name, and its aggregate only when
// the store already publishes it. A below-threshold firm shares its name and
// nothing else — the same threshold as every public surface.
export async function firmContext(firmId: number): Promise<Extract<ProfileContext, { type: 'firm' }> | null> {
  const profile = await publicFirmProfile(firmId);
  if (!profile) return null;
  return {
    type: 'firm',
    firmId,
    name: profile.displayName,
    ...(profile.average !== undefined && profile.count !== undefined
      ? { average: profile.average, count: profile.count }
      : {}),
  };
}

// The firm's listed roster for the firm's own context card: slug and name for
// every recruiter that appears in the public directory, plus that recruiter's
// aggregate only when the store already publishes it (RR-30). An unlisted
// recruiter (no public slug) never appears on any public surface, and a
// below-threshold one appears by name only — the same thresholds everywhere.
export async function rosterContext(firmId: number): Promise<Extract<ProfileContext, { type: 'roster' }>> {
  // One roster query plus the one store-wide aggregate pass the directory already
  // shares, instead of one full anonymousListing() query per roster row. The store
  // publishes a recruiter's average and count on exactly the rows eligibleAggregates()
  // returns — the same approved/current/not-quarantined rows, the same five-distinct-
  // contributor gate listing() applies — so a roster card shows the same numbers that
  // recruiter's own profile shows.
  const [{ rows }, aggregateList] = await Promise.all([
    pool.query('SELECT id::int AS id, public_slug, name, COUNT(*) OVER ()::int AS total FROM recruiters WHERE company_id = $1 AND public_slug IS NOT NULL ORDER BY name LIMIT 50', [firmId]),
    eligibleAggregates(),
  ]);
  const aggregates = new Map(aggregateList
    .filter(aggregate => aggregate.kind === 'recruiter')
    .map(aggregate => [aggregate.id, aggregate] as const));
  const recruiters: RosterEntry[] = (rows as Record<string, unknown>[]).map(row => {
    const aggregate = aggregates.get(Number(row.id));
    return {
      slug: String(row.public_slug),
      name: String(row.name),
      // A published aggregate carries average and count; the quiet rows keep name only.
      ...(aggregate ? { average: aggregate.average, count: aggregate.count } : {}),
    };
  });
  // total is the true listed count across all pages, even if the 50-row display cap truncates the roster.
  return { type: 'roster', recruiters, total: Number(rows[0]?.total ?? 0) };
}

// Every public listing offered as a pick target: the feedback form's About
// field and the review form's target picker share this one query. Rows carry
// only the public picking fields — no internal ids ride along into the page
// payload or the client picker.
export type ListingOption = { kind: 'recruiter' | 'firm'; key: string; name: string };
export async function listingOptions(): Promise<ListingOption[]> {
  const { rows } = await pool.query(`SELECT 'recruiter' AS kind, public_slug AS key, name
    FROM recruiters WHERE public_slug IS NOT NULL
    UNION ALL SELECT 'firm', id::text, name FROM companies ORDER BY name LIMIT 500`);
  return rows.map((row: Record<string, unknown>) =>
    ({ kind: row.kind as ListingOption['kind'], key: String(row.key), name: String(row.name) }));
}

// RR-29 profile rows: only the category and quarter cells that publish on their
// own render, each with its score; the hidden rest folds into one calm sentence
// that never counts them. Pure so tests pin the shape the profile view renders.
export function splitPublishedRows<Row>(rows: readonly Row[], average: (row: Row) => number | null): { published: Row[]; hasHidden: boolean } {
  const published: Row[] = [];
  let hasHidden = false;
  for (const row of rows) {
    const value = average(row);
    if (value === null || value === undefined) hasHidden = true;
    else published.push(row);
  }
  return { published, hasHidden };
}

// RR-32: the one-line subtitle under a profile (and submit-target) name. A
// recruiter linked to a firm is "Recruiter at <Firm>", never a contradictory
// "Independent recruiter"; a name without an id is not enough to claim a firm —
// the same both-present rule the profile's firm link already gates on. The
// synthetic disclosure is the eyebrow's job ("… profile · synthetic"), not this
// line's. Pure so the exact strings are pinned by tests.
export type SubtitleMeta = Pick<ProfileMeta, 'region' | 'companyName' | 'firmId'>;
export function profileSubtitle(kind: 'Recruiter' | 'Firm', meta?: SubtitleMeta): string {
  const region = meta?.region ? ` · ${meta.region}` : '';
  if (kind === 'Firm') return `Recruiting firm · Fictional listing${region}`;
  const at = meta?.companyName && meta?.firmId ? `Recruiter at ${meta.companyName}` : 'Independent recruiter';
  return `${at}${region}`;
}
