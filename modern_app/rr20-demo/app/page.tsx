import Link from 'next/link';
import { canonical } from './origin';
import { directoryEntries } from '../listings';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, resolveSession } from '../session';

export const dynamic = 'force-dynamic';
export const metadata = { alternates: { canonical: canonical('/') } };

function Banner({ error, success }: { error?: string; success?: string }) {
  if (!error && !success) return null;
  return <div className={`banner ${error ? 'error' : 'success'}`}>{error ?? success}</div>;
}

export default async function Directory({ searchParams }: { searchParams: Promise<{ q?: string; error?: string; signedOut?: string }> }) {
  const params = await searchParams;
  const q = typeof params.q === 'string' ? params.q.trim().slice(0, 100) : '';
  const entries = await directoryEntries(q);
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  return <main>
    <Banner error={params.error} success={params.signedOut === '1' ? 'Signed out.' : undefined} />
    <section className="intro">
      <div className="eyebrow"><span className="dot"/> CANDIDATE-FIRST RECRUITING</div>
      <h1>You are the product - <em>at least enjoy the ride</em></h1>
      <p>Discover which partners prioritize candidate experience over quotas. Explore fictional quality signals focused on communication, transparency and professional ethics.</p>
      <form className="search" action="/" method="get">
        <span aria-hidden="true">⌕</span>
        <label className="sr-only" htmlFor="q">Search recruiters and firms</label>
        <input id="q" name="q" defaultValue={q} placeholder="Search recruiters or firms"/>
        <button type="submit">Find a recruiter <span aria-hidden="true">→</span></button>
      </form>
      <div className="intro-foot">
        BROWSE FICTIONAL PROFILES <span>✦</span>
        {user?.role === 'candidate' && <Link href="/submit">SHARE AN EXPERIENCE →</Link>}
        {!user && <Link href="/signin">SIGN IN TO SHARE AN EXPERIENCE →</Link>}
      </div>
    </section>
    <section className="directory">
      <div className="section-head">
        <div>
          <div className="eyebrow muted">PUBLIC DIRECTORY · SYNTHETIC</div>
          <h2>{q ? 'Search results' : 'Find a recruiter or firm'}</h2>
          <p>Named fictional profiles and privacy-protected aggregate feedback. Scores appear only past the five-contributor threshold.</p>
        </div>
        <span className="section-count">{entries.length} LISTINGS</span>
      </div>
      <div className="cards">
        {entries.map(entry => <Link className="card" key={`${entry.kind}-${entry.key}`} href={`/${entry.kind}/${encodeURIComponent(entry.key)}`}>
          <div className="card-top">
            <div className={`avatar ${entry.kind}`}>{entry.kind === 'firm' ? '✦' : entry.name.split(' ').map((s: string) => s[0]).join('').slice(0, 2)}</div>
            <span className="type">{entry.kind === 'firm' ? 'FIRM' : 'RECRUITER'}</span>
          </div>
          <div>
            <h3>{entry.name}</h3>
            <p>{entry.subtitle}</p>
            <p style={{ margin: '8px 0 0' }}>
              {entry.kind === 'recruiter' && entry.verified && <span className="badge verified" style={{ marginRight: 6 }}>VERIFIED OWNER</span>}
              {entry.average !== undefined
                ? <span className="score">{entry.average.toFixed(1)} / 5 <small style={{ color: '#78867c', fontWeight: 400 }}>· {entry.count} contributions</small></span>
                : <span className="badge">NOT ENOUGH REVIEWS YET</span>}
            </p>
          </div>
          <div className="card-bottom">View profile <span>↗</span></div>
        </Link>)}
      </div>
      {entries.length === 0 && <p className="empty">No fictional listings match that search. Try another name.</p>}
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
