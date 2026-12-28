import Link from 'next/link';
import { resolveAppSession } from '../../app-auth';
import { submitIntakeAction } from '../../actions';
import { matchListingReference, MESSAGE_MAX, CONTACT_MAX, RETENTION_DAYS } from '../../intake';
import { listingOptions } from '../../listings';
import ListingPicker from '../listing-picker';
import { canonical } from '../origin';
import { bannerText } from '../../banners';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Feedback, corrections and takedowns · Synthetic Workflow Demo', alternates: { canonical: canonical('/feedback') } };

// RR-9: private intake for site feedback, listing corrections and takedown requests.
// Anyone can file — no account needed — and the acknowledgement is the same generic
// page for everyone. The message and optional contact go only to the site owner's
// private queue; nothing here ever appears on a public page, and there is no receipt
// number or tracking link to enumerate.
// RR-29: sentence-case labels, one searchable About picker over every listing, a
// ?reference= preselect from profile pages, and the retention note moved into the
// What-happens-next card so the form ends on its primary action.
export default async function Feedback({ searchParams }: { searchParams: Promise<{ error?: string; kind?: string; reference?: string }> }) {
  const query = await searchParams;
  const user = await resolveAppSession();
  const rows = await listingOptions();
  const kind = query.kind === 'correction' || query.kind === 'takedown' ? query.kind : 'feedback';
  // Only a reference that matches a real listing preselects; anything stale,
  // malformed or forged falls back to the whole-site default.
  const selected = matchListingReference(rows, query.reference);

  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <div className="split">
      <section className="panel">
        <div className="eyebrow muted">Private · feedback, corrections, takedowns</div>
        <h2>Send the owner a private request</h2>
        <p className="hint">Your message goes only to the site owner — it never appears on any public page, listing or aggregate. We ask for nothing beyond what you type here. There is no receipt number and no tracking link: the same generic acknowledgement is shown to everyone.</p>
        <form action={submitIntakeAction}>
          <div className="field-row">
            <div className="field">
              <label htmlFor="kind">Request type</label>
              <select id="kind" name="kind" defaultValue={kind}>
                <option value="feedback">Feedback about the site</option>
                <option value="correction">Correction to a listing</option>
                <option value="takedown">Takedown request</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="reference-display">About (optional)</label>
              <ListingPicker rows={rows} selected={selected}/>
            </div>
          </div>
          <div className="field">
            <label htmlFor="message">Your private message</label>
            <textarea id="message" name="message" required maxLength={MESSAGE_MAX} rows={6}
              placeholder="What should the owner look at, and why?"></textarea>
          </div>
          <div className="field">
            <label htmlFor="contact">How to reach you (optional)</label>
            <input id="contact" name="contact" maxLength={CONTACT_MAX} placeholder="An email or handle, if you want a reply"/>
          </div>
          <button className="button-primary" type="submit">Send privately</button>
        </form>
      </section>
      <div className="side">
        <section className="panel">
          <div className="eyebrow muted">What happens next</div>
          <h2>Owner triage, no public trail</h2>
          <p className="hint">The sole site owner reads every request privately and may resolve, reject or delete it. Decisions are recorded in a minimal audit trail of actions only — never your words — and requests are never answered or exposed publicly.</p>
          <p className="hint">
            {user
              ? <>Submitting as <b>{user.displayName}</b> — your account is recorded for the owner&apos;s review, and nothing is shown publicly.</>
              : <>Submitting anonymously — no account or email is required.</>}
          </p>
          <p className="hint">Corrections and takedowns need a listing selected above. Private text is deleted after {RETENTION_DAYS} days in this synthetic demo, leaving only minimal non-content records. Nothing is shared with third parties, and there are no attachments.</p>
        </section>
      </div>
    </div>
  </main>;
}
