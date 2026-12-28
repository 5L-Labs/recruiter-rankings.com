import Link from 'next/link';
import pool from '../../../../src/lib/db';
import { resolveAppSession } from '../../../app-auth';
import { REGIONS } from '../../../claims';
import { registerRecruiterAction } from '../../../actions';
import { canonical } from '../../origin';
import { bannerText } from '../../../banners';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Register a listing · Synthetic Workflow Demo', alternates: { canonical: canonical('/register/recruiter') } };

// RR-7: signing in is not proof of ownership. Registering creates the listing unverified
// and files an ownership claim; only a moderator's approval marks the listing verified.
export default async function RegisterRecruiter({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const query = await searchParams;
  const user = await resolveAppSession();
  const signInHint = 'Sign in with a recruiter account to register a listing.';
  const signInHref = `/signin?next=${encodeURIComponent('/register/recruiter')}`;
  if (!user) return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    <section className="panel"><div className="eyebrow muted">Recruiter registration</div>
      <h2>Sign in first</h2><p className="hint"><Link href={signInHref}>{signInHint}</Link></p></section>
  </main>;
  if (user.role !== 'recruiter') return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <section className="panel"><div className="eyebrow muted">Recruiter registration</div>
      <h2>Only recruiter accounts can register listings</h2>
      <p className="hint">You are signed in as a {user.role === 'candidate' ? 'reviewer' : user.role}. Sign in with a recruiter-role account, or create one on the sign-in page.</p></section>
  </main>;
  const firms = await pool.query('SELECT id::int AS id, name FROM companies ORDER BY name LIMIT 500');
  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <section className="panel">
      <div className="eyebrow muted">Recruiter registration · synthetic</div>
      <h2>Register a recruiter listing</h2>
      <p className="hint">Your listing appears immediately with an “ownership not verified” note. A moderator then checks the ownership claim; approval marks the listing verified.</p>
      <form action={registerRecruiterAction}>
        <div className="field">
          <label htmlFor="name">Your name as it should appear</label>
          <input id="name" name="name" required minLength={2} maxLength={60} placeholder="e.g. Alex Rivera"/>
        </div>
        <div className="field">
          <label htmlFor="region">Region</label>
          <select id="region" name="region" defaultValue="US">
            {REGIONS.map(region => <option key={region} value={region}>{region}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="firmId">Firm</label>
          <select id="firmId" name="firmId" defaultValue="">
            <option value="">Register a new firm…</option>
            {firms.rows.map((firm: { id: number; name: string }) => <option key={firm.id} value={firm.id}>{firm.name}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="firmName">New firm name (only if registering a new firm)</label>
          <input id="firmName" name="firmName" maxLength={60} placeholder="e.g. Northwind Talent Partners"/>
        </div>
        <div className="field">
          <label htmlFor="linkedinUrl">LinkedIn profile URL (used only for the ownership claim)</label>
          <input id="linkedinUrl" name="linkedinUrl" type="url" placeholder="https://www.linkedin.com/in/…"/>
        </div>
        <button className="button-primary" type="submit">Register the listing</button>
      </form>
    </section>
  </main>;
}
