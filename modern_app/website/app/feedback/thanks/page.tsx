import Link from 'next/link';
import { canonical } from '../../origin';

export const metadata = { title: 'Thank you · Synthetic Workflow Demo', alternates: { canonical: canonical('/feedback/thanks') } };

// RR-9: the one acknowledgement page, identical for every kind, every identity and
// every outcome. It shows no receipt number, no reference and no echo of what was
// sent, so nothing about a request is enumerable or confirmable from the URL.
export default function FeedbackThanks() {
  return <main className="profile">
    <section className="panel">
      <div className="eyebrow muted">Private · no receipt</div>
      <h2>Thank you.</h2>
      <p className="hint">If your request needs a response or action, the site owner will review it privately. There is no receipt number and no tracking link: the request is visible only to the site owner and never appears on any public page.</p>
      <p className="hint">You can <Link href="/feedback">send another request</Link> or return to the <Link href="/">directory</Link>.</p>
    </section>
  </main>;
}
