import Link from 'next/link';
import pool from '../../../src/lib/db';
import { resolveAppSession } from '../../app-auth';
import { submitIntakeAction } from '../../actions';
import { MESSAGE_MAX, CONTACT_MAX, RETENTION_DAYS } from '../../intake';
import { canonical } from '../origin';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Feedback, corrections and takedowns · Synthetic Workflow Demo', alternates: { canonical: canonical('/feedback') } };

// RR-9: private intake for site feedback, listing corrections and takedown requests.
// Anyone can file — no account needed — and the acknowledgement is the same generic
// page for everyone. The message and optional contact go only to the site owner's
// private queue; nothing here ever appears on a public page, and there is no receipt
// number or tracking link to enumerate.
export default async function Feedback({ searchParams }: { searchParams: Promise<{ error?: string; kind?: string }> }) {
  const query = await searchParams;
  const user = await resolveAppSession();
  const { rows } = await pool.query(`SELECT 'recruiter' AS kind, public_slug AS key, name FROM recruiters WHERE public_slug IS NOT NULL
    UNION ALL SELECT 'firm' AS kind, id::text AS key, name FROM companies ORDER BY name LIMIT 500`);
  const kind = query.kind === 'correction' || query.kind === 'takedown' ? query.kind : 'feedback';

  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {query.error && <div className="banner error">{query.error}</div>}
    <div className="split">
      <section className="panel">
        <div className="eyebrow muted">PRIVATE · FEEDBACK, CORRECTIONS, TAKEDOWNS</div>
        <h2>Send the owner a private request</h2>
        <p className="hint">Your message goes only to the site owner — it never appears on any public page, listing or aggregate. We ask for nothing beyond what you type here. There is no receipt number and no tracking link: the same generic acknowledgement is shown to everyone.</p>
        <form action={submitIntakeAction}>
          <div className="field-row">
            <div className="field">
              <label htmlFor="kind">REQUEST TYPE</label>
              <select id="kind" name="kind" defaultValue={kind}>
                <option value="feedback">Feedback about the site</option>
                <option value="correction">Correction to a listing</option>
                <option value="takedown">Takedown request</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="reference">ABOUT (OPTIONAL)</label>
              <select id="reference" name="reference" defaultValue="">
                <option value="">The whole site</option>
                {rows.map((row: { kind: string; key: string; name: string }) =>
                  <option key={`${row.kind}-${row.key}`} value={`${row.kind}:${row.key}`}>{row.name} ({row.kind})</option>)}
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="message">YOUR PRIVATE MESSAGE</label>
            <textarea id="message" name="message" required maxLength={MESSAGE_MAX} rows={6}
              placeholder="What should the owner look at, and why?"></textarea>
          </div>
          <div className="field">
            <label htmlFor="contact">HOW TO REACH YOU (OPTIONAL)</label>
            <input id="contact" name="contact" maxLength={CONTACT_MAX} placeholder="An email or handle, if you want a reply"/>
          </div>
          <button className="button-primary" type="submit">Send privately</button>
          <p className="hint" style={{ marginTop: 14 }}>
            {user
              ? <>Submitting as <b>{user.displayName}</b> — your account is recorded for the owner&apos;s review, and nothing is shown publicly.</>
              : <>Submitting anonymously — no account or email is required.</>}
            {' '}Corrections and takedowns need a listing selected above. Private text is deleted after {RETENTION_DAYS} days in this synthetic demo, leaving only minimal non-content records. Nothing is shared with third parties, and there are no attachments.
          </p>
        </form>
      </section>
      <div className="side">
        <section className="panel">
          <div className="eyebrow muted">WHAT HAPPENS NEXT</div>
          <h2>Owner triage, no public trail</h2>
          <p className="hint">The sole site owner reads every request privately and may resolve, reject or delete it. Decisions are recorded in a minimal audit trail of actions only — never your words — and requests are never answered or exposed publicly.</p>
        </section>
      </div>
    </div>
  </main>;
}
