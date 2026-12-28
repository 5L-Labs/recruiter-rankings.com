import Link from 'next/link';
import pool from '../../../src/lib/db';
import { resolveAppSession } from '../../app-auth';
import { OUTCOMES } from '../../../reviews/reviews';
import { profileSubtitle } from '../../listings';
import { canonical } from '../origin';
import ReviewForm from './review-form';
import { bannerText } from '../../banners';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Share your experience · Synthetic Workflow Demo', alternates: { canonical: canonical('/submit') } };

// The who-you-are-rating card at the top of the form: identity fields only, and
// the same subtitle string the profile page renders (profileSubtitle), so the
// form confirms the target without leaking anything the profile withholds.
type Target = { kind: 'recruiter' | 'firm'; key: string; name: string; id: number; subtitle: string };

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
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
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
    // The subtitle needs the firm behind the recruiter ("Recruiter at 5L Labs"),
    // so the query joins companies — the same fields profileSubtitle reads.
    const found = await pool.query(`SELECT r.id::int AS id, r.name, r.public_slug AS key, r.region, c.name AS company_name, c.id::int AS firm_id
      FROM recruiters r LEFT JOIN companies c ON c.id = r.company_id WHERE r.public_slug = $1`, [key]);
    if (found.rows[0]) {
      const row = found.rows[0] as Record<string, unknown>;
      target = { kind, key: String(row.key), name: String(row.name), id: Number(row.id),
        subtitle: profileSubtitle('Recruiter', {
          region: row.region ? String(row.region) : undefined,
          companyName: row.company_name ? String(row.company_name) : undefined,
          firmId: row.firm_id ? Number(row.firm_id) : undefined,
        }) };
    }
  } else if (kind === 'firm' && /^[1-9]\d*$/.test(key)) {
    const found = await pool.query('SELECT id::int AS id, name, region FROM companies WHERE id = $1', [Number(key)]);
    if (found.rows[0]) {
      const row = found.rows[0] as Record<string, unknown>;
      target = { kind, key, name: String(row.name), id: Number(row.id),
        subtitle: profileSubtitle('Firm', { region: row.region ? String(row.region) : undefined }) };
    }
  }

  if (!target) {
    const { rows } = await pool.query(`SELECT 'recruiter' AS kind, public_slug AS key, name, id::int AS id FROM recruiters WHERE public_slug IS NOT NULL
      UNION ALL SELECT 'firm' AS kind, id::text AS key, name, id FROM companies ORDER BY name LIMIT 500`);
    return <main className="profile">
      <Link className="back" href="/">← &nbsp; Back to directory</Link>
      {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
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

  const maxMonth = new Date().toISOString().slice(0, 7);
  const profileHref = target.kind === 'firm' ? `/firm/${target.key}` : `/recruiter/${target.key}`;
  // RR-32: the target card at the top of the form carries the back link now, so
  // the outer rail link this page used to render is gone on this variant — the
  // gate and picker variants keep theirs.
  return <main className="profile">
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <section className="panel">
      <div className="eyebrow muted">Structured experience · no free text</div>
      <div className="target-card">
        <h2>{target.name}</h2>
        <p className="target-subtitle">{target.subtitle}</p>
        <Link className="target-back" href={profileHref}>← &nbsp; Back to profile</Link>
      </div>
      <p className="hint">Score the overall experience and any categories you can speak to. Scores are 1 (poor) to 5 (excellent). Your submission is anonymous in public and lands pending moderation.</p>
      <ReviewForm kind={target.kind} targetKey={target.key} targetId={target.id} outcomes={OUTCOMES} maxMonth={maxMonth}/>
    </section>
  </main>;
}
