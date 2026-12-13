import pool from '../src/lib/db';
import { eligibleAggregates, anonymousListing, anonymousFirmListing, type TargetAggregate } from '../rr8/reviews';

// Every public surface goes through these functions so the five-distinct-approved-contributor
// threshold is applied everywhere: directory, profile, firm page, sitemap and JSON.
// The store's listing()/eligibleAggregates() already hide aggregates below the threshold;
// this layer only adds identity metadata (region, firm, verified) for display.

export type DirectoryEntry = {
  kind: 'recruiter' | 'firm';
  key: string;                 // recruiter slug or firm id as text
  name: string;
  subtitle: string;            // region/company for recruiters, 'Recruiting firm' for firms
  verified: boolean;           // moderators approved the ownership claim
  average?: number;            // present only when the threshold is met
  count?: number;
};

export async function directoryEntries(query = ''): Promise<DirectoryEntry[]> {
  const q = query.trim().slice(0, 100);
  const aggregates = new Map<string, TargetAggregate>([]);
  for (const aggregate of await eligibleAggregates())
    aggregates.set(`${aggregate.kind}:${aggregate.id}`, aggregate);
  const { rows } = await pool.query(`SELECT 'recruiter' AS kind, r.public_slug AS key, r.name, COALESCE(c.name, 'Independent recruiter') AS subtitle,
      (r.verified_at IS NOT NULL) AS verified, r.id::int AS id FROM recruiters r LEFT JOIN companies c ON c.id = r.company_id
      WHERE r.public_slug IS NOT NULL AND position(lower($1) in lower(r.name)) > 0
    UNION ALL SELECT 'firm' AS kind, c.id::text AS key, c.name, 'Recruiting firm', true, c.id::int FROM companies c
      WHERE position(lower($1) in lower(c.name)) > 0
    ORDER BY name LIMIT 100`, [q]);
  return rows.map((row: Record<string, unknown>) => {
    const aggregate = aggregates.get(`${row.kind}:${row.id}`);
    return {
      kind: row.kind as DirectoryEntry['kind'],
      key: String(row.key),
      name: String(row.name),
      subtitle: String(row.subtitle),
      verified: Boolean(row.verified),
      ...(aggregate ? { average: aggregate.average, count: aggregate.count } : {}),
    };
  });
}

export type ProfileMeta = { region?: string; verified: boolean; companyName?: string; firmId?: number };
async function recruiterMeta(slug: string): Promise<ProfileMeta | null> {
  const { rows } = await pool.query(`SELECT r.region, (r.verified_at IS NOT NULL) AS verified, c.name AS company_name, c.id::int AS firm_id
    FROM recruiters r LEFT JOIN companies c ON c.id = r.company_id WHERE r.public_slug = $1`, [slug]);
  if (!rows[0]) return null;
  const row = rows[0] as Record<string, unknown>;
  return { region: row.region ? String(row.region) : undefined, verified: Boolean(row.verified),
    companyName: row.company_name ? String(row.company_name) : undefined, firmId: row.firm_id ? Number(row.firm_id) : undefined };
}

// The JSON payload shares the store's thresholded output, plus identity metadata.
export type PublicProfile = {
  slug?: string;                 // recruiters
  id?: number;                    // firms
  displayName: string;
  count?: number;                 // present only when the threshold is met
  average?: number;
  dimensions?: Record<string, number>;
  meta?: ProfileMeta;
};
export async function publicRecruiterProfile(slug: string): Promise<PublicProfile | null> {
  const profile = await anonymousListing(slug);
  if (!profile) return null;
  return { ...profile, meta: await recruiterMeta(slug) ?? undefined };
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
