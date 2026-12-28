import Link from 'next/link';
import { redirect } from 'next/navigation';
import Avatar from './avatar';
import Star from './star';
import { canonical } from './origin';
import { DIRECTORY_PAGE_SIZE, directoryEntries, directoryFacets, directoryHref, firmFilterSuggestion, normalizeDirectoryFilters } from '../listings';
import { DIMENSIONS } from '../../reviews/reviews';
import { DIMENSION_LABELS } from '../labels';
import { resolveAppSession } from '../app-auth';
import { bannerText } from '../banners';

export const dynamic = 'force-dynamic';
export const metadata = { alternates: { canonical: canonical('/') } };

function Banner({ error, success }: { error?: string; success?: string }) {
  if (!error && !success) return null;
  return <div className={`banner ${error ? 'error' : 'success'}`}>{error ?? success}</div>;
}

// The hero's illustrative review card: ratings only, drawn from the real category
// list so it can never drift from what the form asks, flagged as an example in the
// flag, the caption and the closing note. It is never tied to a real listing.
const SAMPLE_RATINGS: Record<string, number> = {
  expectation_management: 4.5,
  job_match_quality: 4,
  professionalism_respect: 4.5,
  responsiveness: 4,
  role_clarity: 4,
};

// One readable line under the name (RR-29): "Recruiter at Goldner and Sons · EU"
// for people and "Recruiting firm · EU" for firms, allowed to wrap naturally.
// The company size moved to the card footer, opposite the rating.
function cardMeta(kind: 'recruiter' | 'firm', subtitle: string, region?: string): string {
  const role = kind === 'recruiter'
    ? subtitle === 'Independent recruiter' ? subtitle : `Recruiter at ${subtitle}`
    : 'Recruiting firm';
  return [role, region].filter(Boolean).join(' · ');
}

export default async function Directory({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const { filters, page } = normalizeDirectoryFilters(params);
  const [{ entries, total }, facets, user] = await Promise.all([directoryEntries(filters, page), directoryFacets(), resolveAppSession()]);
  const totalPages = Math.max(1, Math.ceil(total / DIRECTORY_PAGE_SIZE));
  const filtered = Boolean(filters.q || filters.kind || filters.region || filters.company || filters.size);
  const suggestion = total === 0 ? firmFilterSuggestion(filters) : null;
  // directoryHref drops the page param on page 1, so an over-range redirect on
  // a single-page filtered result keeps the filters but loses "&page=1".
  const pageHref = (target: number) => directoryHref(filters, target);
  // An out-of-range page has no content: land on the last real page instead of
  // showing "Page 4 of 3" next to an empty grid. Filters are preserved.
  if (total > 0 && page > totalPages) redirect(pageHref(totalPages));
  return <main>
    <Banner error={bannerText(params.error)} success={params.signedOut === '1' ? 'Signed out.' : undefined} />
    <section className="intro">
      <div className="intro-copy">
        <span className="hero-pill">Candidate-first recruiting</span>
        <h1>You are the product - <em>at least enjoy the ride</em></h1>
        <p>Discover which partners prioritize candidate experience over quotas. Explore fictional quality signals focused on communication, transparency and professional ethics.</p>
        <form className="search" action="/" method="get">
          <div className="search-row">
            <span aria-hidden="true">⌕</span>
            <label className="sr-only" htmlFor="q">Search recruiters and firms</label>
            <input id="q" name="q" defaultValue={filters.q} placeholder="Search recruiters or firms"/>
            {/* The Everyone/Recruiters/Firms toggle: real radios inside the form, so
                switching and submitting need no script and keyboard focus is native. */}
            <fieldset className="kind-toggle">
              <legend className="sr-only">Show</legend>
              <label className="segment">
                <input type="radio" name="kind" value="" defaultChecked={filters.kind === ''}/>
                <span>Everyone</span>
              </label>
              <label className="segment">
                <input type="radio" name="kind" value="recruiter" defaultChecked={filters.kind === 'recruiter'}/>
                <span>Recruiters</span>
              </label>
              <label className="segment">
                <input type="radio" name="kind" value="firm" defaultChecked={filters.kind === 'firm'}/>
                <span>Firms</span>
              </label>
            </fieldset>
            <button type="submit">Find a recruiter <span aria-hidden="true">→</span></button>
          </div>
          <div className="filter-row">
            <span className="filter-group">
              <label htmlFor="region">Region</label>
              <select id="region" name="region" defaultValue={filters.region}>
                <option value="">All regions</option>
                {facets.regions.map(region => <option key={region} value={region}>{region}</option>)}
              </select>
            </span>
            <span className="filter-group">
              <label htmlFor="size">Firm size</label>
              <select id="size" name="size" defaultValue={filters.size}>
                <option value="">Any size</option>
                {facets.sizes.map(size => <option key={size} value={size}>{size}</option>)}
              </select>
            </span>
            <span className="filter-group wide">
              <label htmlFor="company">Firm name</label>
              <input id="company" name="company" defaultValue={filters.company} placeholder="Filter by firm, e.g. Becker"/>
            </span>
          </div>
        </form>
        {/* The review CTA is secondary to search (RR-28): reviewers go straight to the
            form; a signed-out visitor signs in and lands back on the same form. */}
        <p className="hero-actions">
          {user?.role === 'candidate'
            ? <Link className="button-secondary" href="/submit">Submit a review →</Link>
            : !user
              ? <Link className="button-secondary" href="/signin?next=%2Fsubmit">Submit a review →</Link>
              : null}
          <span className="hint">Every review is structured — ratings, a date and an outcome. No free text.</span>
        </p>
      </div>
      <div className="hero-sample" aria-label="Example review card, illustrative ratings only">
        <span className="sample-flag">Example</span>
        <h2>What a review looks like</h2>
        <p className="sample-sub">How one candidate rated a fictional recruiter.</p>
        <div className="sample-rows">
          {DIMENSIONS.map(dimension => <div key={dimension}>
            <span>{DIMENSION_LABELS[dimension]}</span>
            <strong>{SAMPLE_RATINGS[dimension]} / 5</strong>
          </div>)}
          <div className="overall-row"><span>Overall experience</span><strong>4.4 / 5</strong></div>
        </div>
        <p className="sample-note">Illustrative ratings only — not a real profile. Real scores appear once five distinct contributors are approved.</p>
      </div>
    </section>
    <section className="directory">
      <div className="section-head">
        <div>
          <div className="eyebrow muted">Public directory · synthetic</div>
          <h2>{filtered ? 'Filtered results' : 'Find a recruiter or firm'}</h2>
          <p>Named fictional profiles and privacy-protected aggregate feedback. Scores appear only past the five-contributor threshold.</p>
        </div>
        <span className="section-count">{total} {total === 1 ? 'listing' : 'listings'}</span>
      </div>
      <div className="cards">
        {entries.map(entry => {
          const badge = entry.kind === 'recruiter' && entry.verification === 'linkedin' ? <span className="badge verified">Verified owner</span>
            : entry.kind === 'recruiter' && entry.verification === 'moderator' ? <span className="badge verified">Moderator Approved (No IDP)</span>
            : null;
          return <Link className="card" key={`${entry.kind}-${entry.key}`} href={`/${entry.kind}/${encodeURIComponent(entry.key)}`}>
          <Avatar name={entry.name} kind={entry.kind}/>
          <div>
            <h3>{entry.name}</h3>
            <p className="card-meta">{cardMeta(entry.kind, entry.subtitle, entry.region)}</p>
            {badge && <div className="card-signal">{badge}</div>}
            {entry.topTrait && <span className="trait-chip">Strong on {DIMENSION_LABELS[entry.topTrait.dimension].toLowerCase()}</span>}
          </div>
          {/* RR-29 card footer: the rating (a terracotta star, the score, and the
              distinct-contributor review count) sits on the left; the company
              size sits opposite it on the right. */}
          <div className="card-foot">
            {entry.average !== undefined
              ? <span className="rating">
                  <Star size={14}/>
                  <span className="score">{entry.average.toFixed(1)}</span>
                  <span className="reviews">/ 5 · {entry.count} {entry.count === 1 ? 'review' : 'reviews'}</span>
                </span>
              : <span className="awaiting">Awaiting 5 reviews</span>}
            {entry.size && <span className="company-size">{entry.size}</span>}
          </div>
        </Link>;})}
      </div>
      {entries.length === 0 && <div className="empty-state">
        <p className="empty">No fictional listings match those filters. Try another name or clear a filter.</p>
        {/* The firm filter matches companies only; when its text is the whole query,
            offer the same text as a name search — that is where person names live. */}
        {suggestion && <p className="empty">
          Looking for a person? <Link href={suggestion.href}>Search “{suggestion.name}” by name instead →</Link>
        </p>}
      </div>}
      {totalPages > 1 && <nav className="pagination" aria-label="Directory pages">
        {page > 1 ? <Link href={pageHref(page - 1)}>← Previous</Link> : <span/>}
        <span className="muted">Page {page} of {totalPages}</span>
        {page < totalPages ? <Link href={pageHref(page + 1)}>Next →</Link> : <span/>}
      </nav>}
    </section>
    <section className="privacy">
      <div className="privacy-icon">✳</div>
      <div>
        <strong>Privacy is built into the picture.</strong>
        <p>Scores appear only when at least five distinct contributors have been approved. Each category has its own threshold. <Link href="/methodology">Read the methodology →</Link></p>
      </div>
      <span>Our approach</span>
    </section>
  </main>;
}
