import Link from 'next/link';
import { DIMENSION_LABELS } from '../labels';
import type { PublicProfile } from '../listings';
import type { SessionUser } from '../session';

// Renders the public profile: identity always; the overall score, count and per-category
// cells only when the store has already applied the five-distinct-approved threshold.
export default function ProfileView({ profile, kind, url, user, submitKey }: {
  profile: PublicProfile;
  kind: 'Recruiter' | 'Firm';
  url: string;
  user: SessionUser | null;
  submitKey: string;
}) {
  const meta = profile.meta;
  const submitHref = kind === 'Firm'
    ? `/submit?kind=firm&key=${encodeURIComponent(submitKey)}`
    : `/submit?kind=recruiter&key=${encodeURIComponent(submitKey)}`;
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
            {Object.keys(profile.dimensions ?? {}).length
              ? <dl className="dimensions">{Object.entries(profile.dimensions ?? {}).map(([name, avg]) =>
                  <div key={name}><dt>{DIMENSION_LABELS[name as keyof typeof DIMENSION_LABELS] ?? name}</dt><dd>{avg.toFixed(1)} <small>/ 5</small></dd></div>)}</dl>
              : <p>Category scores are not available yet.</p>}
          </>}
        {kind === 'Recruiter' && user?.role === 'candidate'
          ? <p style={{ marginTop: 20 }}><Link className="badge" href={submitHref}>SHARE YOUR EXPERIENCE →</Link></p>
          : null}
        {!user && <p style={{ marginTop: 20 }}><Link className="badge" href="/signin">SIGN IN TO SHARE YOUR EXPERIENCE →</Link></p>}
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
