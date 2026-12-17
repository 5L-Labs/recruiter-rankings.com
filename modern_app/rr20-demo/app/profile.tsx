import Link from 'next/link';
import { DIMENSION_LABELS } from '../labels';
import { DIMENSIONS } from '../../rr8/reviews';
import type { QuarterlyTrend } from '../../rr8/trends';
import type { PublicProfile } from '../listings';
import type { SessionUser } from '../session';

// Renders the public profile: identity always; the overall score, count and per-category
// cells only when the store has already applied the five-distinct-approved threshold.
// Below-threshold categories render as "not enough reviews yet" instead of disappearing,
// so qualifying profiles always show the full eight-category picture. The quarterly
// trend follows the same standard per quarter cell, and the store withholds the whole
// series when publishing it would leave exactly one hidden group recoverable by
// subtraction — the profile then says so without revealing anything.
export default function ProfileView({ profile, trend, kind, url, user, submitKey }: {
  profile: PublicProfile;
  trend: QuarterlyTrend;
  kind: 'Recruiter' | 'Firm';
  url: string;
  user: SessionUser | null;
  submitKey: string;
}) {
  const meta = profile.meta;
  const submitHref = kind === 'Firm'
    ? `/submit?kind=firm&key=${encodeURIComponent(submitKey)}`
    : `/submit?kind=recruiter&key=${encodeURIComponent(submitKey)}`;
  // Signed-out visitors land on sign-in and come straight back to the review form.
  const reviewHref = user ? submitHref : `/signin?next=${encodeURIComponent(submitHref)}`;
  const data = { '@context': 'https://schema.org', '@type': kind === 'Firm' ? 'Organization' : 'Person', name: profile.displayName, url,
    ...(profile.average !== undefined && profile.count !== undefined
      ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: profile.average, ratingCount: profile.count, bestRating: 5, worstRating: 1 } }
      : {}) };
  return <main className="profile">
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }} />
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    <section className="profile-head">
      <div className={`avatar large ${kind.toLowerCase()}`}>{kind === 'Firm' ? '✦' : profile.displayName.split(' ').map(s => s[0]).join('').slice(0, 2)}</div>
      <div>
        <div className="eyebrow muted">{kind.toUpperCase()} PROFILE <span> / SYNTHETIC</span></div>
        <h1>{profile.displayName}</h1>
        <p>
          {kind === 'Firm' ? 'Recruiting firm' : 'Independent recruiter'} · Fictional listing
          {meta?.region && <> · {meta.region}</>}
        </p>
        <p style={{ margin: '8px 0 0' }}>
          {kind === 'Recruiter' && (meta?.verified
            ? <span className="badge verified">VERIFIED OWNER</span>
            : <span className="badge">OWNERSHIP NOT VERIFIED YET</span>)}
          {kind === 'Recruiter' && meta?.companyName && meta?.firmId && <> <Link className="badge" href={`/firm/${meta.firmId}`}>{meta.companyName} ↗</Link></>}
        </p>
      </div>
    </section>
    <div className="profile-grid">
      <section className="summary">
        <div className="eyebrow muted">CANDIDATE EXPERIENCE</div>
        <h2>At a glance</h2>
        {profile.average === undefined
          ? <div className="not-enough"><span>✳</span><h3>Getting the full picture</h3><p>Aggregate feedback will appear when the privacy threshold is met.</p></div>
          : <>
            <div className="overall">
              <strong>{profile.average.toFixed(1)}</strong>
              <div><span>OVERALL SCORE</span><p>out of 5 · {profile.count} approved contributions</p></div>
            </div>
            <div className="divider"/>
            <h3 className="breakdown-title">By category</h3>
            <dl className="dimensions">{DIMENSIONS.map(dimension => {
              const average = profile.dimensions?.[dimension];
              return average === null || average === undefined
                ? <div key={dimension}><dt>{DIMENSION_LABELS[dimension]}</dt><dd className="pending">Not enough reviews yet</dd></div>
                : <div key={dimension}><dt>{DIMENSION_LABELS[dimension]}</dt><dd>{average.toFixed(1)} <small>/ 5</small></dd></div>;
            })}</dl>
            <div className="divider"/>
            <h3 className="breakdown-title">By quarter</h3>
            {trend === null
              ? <p style={{ color: 'var(--ink-2)', fontSize: 14, margin: '14px 0 0' }}>Not enough published quarters to show a trend yet.</p>
              : <dl className="dimensions">{trend.cells.map(cell =>
                  cell.average === null || cell.contributors === null
                    ? <div key={cell.label}><dt>{cell.label}</dt><dd className="pending">Not enough reviews yet</dd></div>
                    : <div key={cell.label}><dt>{cell.label}</dt><dd>{cell.average.toFixed(1)} <small>/ 5 · {cell.contributors} contributions</small></dd></div>)}</dl>}
          </>}
        {/* The prominent review call to action: reviewers go straight to the form;
            everyone else signs in first and lands back on the same form. */}
        {user?.role === 'candidate'
          ? <p style={{ marginTop: 20 }}><Link className="button-primary" href={submitHref}>Review this {kind.toLowerCase()} →</Link></p>
          : !user
            ? <p style={{ marginTop: 20 }}><Link className="button-primary" href={reviewHref}>Review this {kind.toLowerCase()} →</Link></p>
            : null}
      </section>
      <aside className="aside">
        <div className="aside-icon">⌁</div>
        <div className="eyebrow muted">THE PRIVACY STANDARD</div>
        <h3>Context without compromise.</h3>
        <p>Only aggregated scores are shown. An overall score or category needs at least five distinct approved contributors.</p>
        <div className="aside-bottom">STRUCTURED FEEDBACK <span>↗</span></div>
      </aside>
    </div>
  </main>;
}
