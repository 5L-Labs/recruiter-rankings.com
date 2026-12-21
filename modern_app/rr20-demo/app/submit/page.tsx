import Link from 'next/link';
import pool from '../../../src/lib/db';
import { resolveAppSession } from '../../app-auth';
import { DIMENSIONS, OUTCOMES } from '../../../rr8/reviews';
import { DIMENSION_LABELS, OUTCOME_LABELS } from '../../labels';
import { submitReviewAction } from '../../actions';
import { canonical } from '../origin';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Share your experience · Synthetic Workflow Demo', alternates: { canonical: canonical('/submit') } };

type Target = { kind: 'recruiter' | 'firm'; key: string; name: string; id: number };

// Structured-only review submission: overall score plus any of the categories on the
// one list, a date and an outcome. No free-text field exists anywhere in the flow.
export default async function Submit({ searchParams }: { searchParams: Promise<{ kind?: string; key?: string; error?: string }> }) {
  const query = await searchParams;
  const user = await resolveAppSession();
  // The sign-in target sends the visitor straight back to this review form (RR-10
  // item 6), keeping whatever kind/key they arrived with.
  const nextParams = new URLSearchParams();
  if (query.kind) nextParams.set('kind', query.kind);
  if (query.key) nextParams.set('key', query.key);
  const submitHref = nextParams.size ? `/submit?${nextParams.toString()}` : '/submit';
  const signInHref = `/signin?next=${encodeURIComponent(submitHref)}`;
  const signInHint = 'Sign in with a reviewer account to share an experience.';
  if (!user) return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    <section className="panel"><div className="eyebrow muted">Share an experience</div>
      <h2>Sign in first</h2>
      <p className="hint">{signInHint}</p>
      {/* RR-30: the direct way in — one primary button to the sign-in page, which
          returns the visitor straight back to this form (kind and key intact). */}
      <p style={{ margin: '4px 0 0' }}><Link className="button-primary" href={signInHref}>Sign in to share a review →</Link></p>
    </section>
  </main>;
  if (user.role !== 'candidate') return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {query.error && <div className="banner error">{query.error}</div>}
    <section className="panel"><div className="eyebrow muted">Share an experience</div>
      <h2>Only reviewer accounts can submit experiences</h2>
      <p className="hint">You are signed in as a {user.role === 'candidate' ? 'reviewer' : user.role}. Sign in with a reviewer-role account, or create one on the sign-in page.</p></section>
  </main>;

  // Links from profiles pass kind and key separately; the picker passes them packed as "kind:key".
  const raw = typeof query.key === 'string' ? query.key : '';
  const separator = raw.indexOf(':');
  const picked = separator >= 0 ? [raw.slice(0, separator), raw.slice(separator + 1)] : [query.kind ?? null, raw];
  const kind = picked[0] === 'firm' ? 'firm' : picked[0] === 'recruiter' ? 'recruiter' : null;
  const key = picked[1] ?? '';
  let target: Target | null = null;
  if (kind === 'recruiter' && key) {
    const found = await pool.query('SELECT id::int AS id, name, public_slug AS key FROM recruiters WHERE public_slug = $1', [key]);
    if (found.rows[0]) target = { kind, key: String(found.rows[0].key), name: String(found.rows[0].name), id: Number(found.rows[0].id) };
  } else if (kind === 'firm' && /^[1-9]\d*$/.test(key)) {
    const found = await pool.query('SELECT id::int AS id, name FROM companies WHERE id = $1', [Number(key)]);
    if (found.rows[0]) target = { kind, key, name: String(found.rows[0].name), id: Number(found.rows[0].id) };
  }

  if (!target) {
    const { rows } = await pool.query(`SELECT 'recruiter' AS kind, public_slug AS key, name, id::int AS id FROM recruiters WHERE public_slug IS NOT NULL
      UNION ALL SELECT 'firm' AS kind, id::text AS key, name, id FROM companies ORDER BY name LIMIT 500`);
    return <main className="profile">
      <Link className="back" href="/">← &nbsp; Back to directory</Link>
      {query.error && <div className="banner error">{query.error}</div>}
      <section className="panel">
        <div className="eyebrow muted">Share an experience</div>
        <h2>Who did you work with?</h2>
        <p className="hint">Pick the recruiter or firm you experienced. Your review lands pending until a moderator approves it.</p>
        <form action="/submit" method="get">
          <div className="field">
            <label htmlFor="key">Recruiter or firm</label>
            <select id="key" name="key" required defaultValue="">
              <option value="" disabled>Pick one…</option>
              {rows.map((row: { kind: string; key: string; name: string }) =>
                <option key={`${row.kind}-${row.key}`} value={`${row.kind === 'firm' ? 'firm' : 'recruiter'}:${row.key}`}>{row.name} ({row.kind === 'firm' ? 'firm' : 'recruiter'})</option>)}
            </select>
          </div>
          <button className="button-primary" type="submit">Continue</button>
        </form>
      </section>
    </main>;
  }

  const today = new Date().toISOString().slice(0, 10);
  return <main className="profile">
    <Link className="back" href={target.kind === 'firm' ? `/firm/${target.key}` : `/recruiter/${target.key}`}>← &nbsp; Back to the profile</Link>
    {query.error && <div className="banner error">{query.error}</div>}
    <section className="panel">
      <div className="eyebrow muted">Structured experience · no free text</div>
      <h2>Rate {target.name}</h2>
      <p className="hint">Score the overall experience and any categories you can speak to. Scores are 1 (poor) to 5 (excellent). Your submission is anonymous in public and lands pending moderation.</p>
      <form action={submitReviewAction}>
        <input type="hidden" name="kind" value={target.kind}/>
        <input type="hidden" name="key" value={target.key}/>
        <input type="hidden" name="targetId" value={target.id}/>
        <div className="field">
          <label htmlFor="rating">Overall experience (required)</label>
          <select id="rating" name="rating" required defaultValue="5">
            {[5, 4, 3, 2, 1].map(value => <option key={value} value={value}>{value} — {['Poor', 'Below average', 'Average', 'Good', 'Excellent'][value - 1]}</option>)}
          </select>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="occurredAt">When did it happen?</label>
            <input id="occurredAt" name="occurredAt" type="date" max={today}/>
          </div>
          <div className="field">
            <label htmlFor="outcome">Outcome</label>
            <select id="outcome" name="outcome" defaultValue="">
              <option value="">Prefer not to say</option>
              {OUTCOMES.map(outcome => <option key={outcome} value={outcome}>{OUTCOME_LABELS[outcome]}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="wouldRecommend">Would you recommend them?</label>
            <select id="wouldRecommend" name="wouldRecommend" defaultValue="">
              <option value="">Prefer not to say</option>
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </select>
          </div>
        </div>
        <div className="eyebrow muted" style={{ margin: '16px 0 8px' }}>Categories — score at least one</div>
        <div className="field-row">
          {DIMENSIONS.map(dimension => <div className="field" key={dimension}>
            <label htmlFor={`dimension_${dimension}`}>{DIMENSION_LABELS[dimension]}</label>
            <select id={`dimension_${dimension}`} name={`dimension_${dimension}`} defaultValue="">
              <option value="">N/A</option>
              {[5, 4, 3, 2, 1].map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </div>)}
        </div>
        <button className="button-primary" type="submit">Submit for moderation</button>
      </form>
    </section>
  </main>;
}
