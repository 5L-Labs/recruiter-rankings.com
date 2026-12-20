import Link from 'next/link';
import { redirect } from 'next/navigation';
import { canonical } from './origin';
import { DIRECTORY_PAGE_SIZE, directoryEntries, directoryFacets, directoryHref, firmFilterSuggestion, normalizeDirectoryFilters } from '../listings';
import { resolveAppSession } from '../app-auth';

export const dynamic = 'force-dynamic';
export const metadata = { alternates: { canonical: canonical('/') } };

function Banner({ error, success }: { error?: string; success?: string }) {
  if (!error && !success) return null;
  return <div className={`banner ${error ? 'error' : 'success'}`}>{error ?? success}</div>;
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
    <Banner error={typeof params.error === 'string' ? params.error : undefined} success={params.signedOut === '1' ? 'Signed out.' : undefined} />
    <section className="intro">
      <div className="eyebrow"><span className="dot"/> CANDIDATE-FIRST RECRUITING</div>
      <h1>You are the product - <em>at least enjoy the ride</em></h1>
      <p>Discover which partners prioritize candidate experience over quotas. Explore fictional quality signals focused on communication, transparency and professional ethics.</p>
      <form className="search" action="/" method="get">
        <div className="search-row">
          <span aria-hidden="true">⌕</span>
          <label className="sr-only" htmlFor="q">Search recruiters and firms</label>
          <input id="q" name="q" defaultValue={filters.q} placeholder="Search recruiters or firms"/>
          <button type="submit">Find a recruiter <span aria-hidden="true">→</span></button>
          {/* The prominent review CTA: reviewers go straight to the form; a signed-out
              visitor signs in and lands back on the same form. */}
          {user?.role === 'candidate'
            ? <Link className="button-primary search-cta" href="/submit">Submit a review</Link>
            : !user
              ? <Link className="button-primary search-cta" href="/signin?next=%2Fsubmit">Submit a review</Link>
              : null}
        </div>
        <div className="filter-row">
          <span className="filter-group">
            <label htmlFor="kind">SHOW</label>
            <select id="kind" name="kind" defaultValue={filters.kind}>
              <option value="">Everyone</option>
              <option value="recruiter">Recruiters only</option>
              <option value="firm">Firms only</option>
            </select>
          </span>
          <span className="filter-group">
            <label htmlFor="region">REGION</label>
            <select id="region" name="region" defaultValue={filters.region}>
              <option value="">All regions</option>
              {facets.regions.map(region => <option key={region} value={region}>{region}</option>)}
            </select>
          </span>
          <span className="filter-group">
            <label htmlFor="size">FIRM SIZE</label>
            <select id="size" name="size" defaultValue={filters.size}>
              <option value="">Any size</option>
              {facets.sizes.map(size => <option key={size} value={size}>{size}</option>)}
            </select>
          </span>
          <span className="filter-group wide">
            <label htmlFor="company">FIRM NAME</label>
            <input id="company" name="company" defaultValue={filters.company} placeholder="Filter by recruiting firm, e.g. Becker"/>
          </span>
        </div>
      </form>
      <div className="intro-foot">
        BROWSE FICTIONAL PROFILES <span>✦</span>
      </div>
    </section>
    <section className="directory">
      <div className="section-head">
        <div>
          <div className="eyebrow muted">PUBLIC DIRECTORY · SYNTHETIC</div>
          <h2>{filtered ? 'Filtered results' : 'Find a recruiter or firm'}</h2>
          <p>Named fictional profiles and privacy-protected aggregate feedback. Scores appear only past the five-contributor threshold.</p>
        </div>
        <span className="section-count">{total} {total === 1 ? 'LISTING' : 'LISTINGS'}</span>
      </div>
      <div className="cards">
        {entries.map(entry => <Link className="card" key={`${entry.kind}-${entry.key}`} href={`/${entry.kind}/${encodeURIComponent(entry.key)}`}>
          <div className="card-top">
            <div className={`avatar ${entry.kind}`}>{entry.kind === 'firm' ? '✦' : entry.name.split(' ').map((s: string) => s[0]).join('').slice(0, 2)}</div>
            <div className="chips">
              <span className="type">{entry.kind === 'firm' ? 'FIRM' : 'RECRUITER'}</span>
              {entry.region && <span className="type">{entry.region}</span>}
              {entry.size && <span className="type">{entry.size}</span>}
            </div>
          </div>
          <div>
            <h3>{entry.name}</h3>
            <p>{entry.subtitle}</p>
            <p style={{ margin: '8px 0 0' }}>
              {entry.kind === 'recruiter' && entry.verification === 'linkedin' && <span className="badge verified" style={{ marginRight: 6 }}>VERIFIED OWNER</span>}
              {entry.kind === 'recruiter' && entry.verification === 'moderator' && <span className="badge verified" style={{ marginRight: 6 }}>Moderator Approved (No IDP)</span>}
              {entry.average !== undefined
                ? <span className="score">{entry.average.toFixed(1)} / 5 <small style={{ color: 'var(--ink-3)', fontWeight: 400 }}>· {entry.count} contributions</small></span>
                : <span className="badge">NOT ENOUGH REVIEWS YET</span>}
            </p>
          </div>
          <div className="card-bottom">View profile <span>↗</span></div>
        </Link>)}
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
      <span>OUR APPROACH</span>
    </section>
  </main>;
}
