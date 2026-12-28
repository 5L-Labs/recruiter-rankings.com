import Link from 'next/link';
import { appAuthStatus, resolveAppSession, isAppOwnerModerator } from '../../../app-auth';
import { ownerIntakeQueue, intakeCounts, intakeEvents, type IntakeRequestRow } from '../../../intake';
import { decideIntakeAction, purgeIntakeAction } from '../../../actions';
import { canonical } from '../../origin';
import { bannerText } from '../../../banners';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Private requests · Synthetic Workflow Demo', robots: { index: false, follow: false }, alternates: { canonical: canonical('/moderate/feedback') } };

const formatDate = (value: Date) => value.toISOString().slice(0, 16).replace('T', ' ');
const KIND_LABELS = { feedback: 'Feedback', correction: 'Correction', takedown: 'Takedown' } as const;
const STATUS_LABELS = { pending: 'Pending', resolved: 'Resolved', rejected: 'Rejected' } as const;

// RR-9: the owner-only queue for private feedback, corrections and takedown requests.
// This page is the one place the exact private text is shown; opening it also applies
// the provisional retention cutoff, so stale private text deletes itself on arrival.
export default async function FeedbackQueue({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const query = await searchParams;
  const auth = appAuthStatus();
  const user = await resolveAppSession();
  if (!user || !(await isAppOwnerModerator(user))) return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <section className="panel"><div className="eyebrow muted">Private requests</div>
      <h2>Owner moderation only</h2>
      <p className="hint">{auth.clerk
        ? <>Sign in with the one configured owner Clerk account to read private requests.</>
        : <><Link href="/signin">Owner sign-in</Link> is required to read private requests.</>}</p></section>
  </main>;

  // The queue read applies the retention cutoff inside ownerIntakeQueue, so await it
  // first; counts and events must not be read before the cutoff has purged stale text.
  const requests = await ownerIntakeQueue();
  const [counts, events] = await Promise.all([intakeCounts(), intakeEvents()]);
  const pending = requests.filter(request => request.status === 'pending' && request.purgedAt === null);
  const decided = requests.filter(request => !(request.status === 'pending' && request.purgedAt === null));

  const targetCell = (request: IntakeRequestRow) => request.targetKind === 'site'
    ? <div>The whole site</div>
    : <div><b>{request.targetName}</b> ({request.targetKind})
      <div><Link href={request.targetKind === 'recruiter' ? `/recruiter/${request.targetKey}` : `/firm/${request.targetKey}`}>View listing</Link></div></div>;

  const messageCell = (request: IntakeRequestRow) => request.purgedAt
    ? <span className="badge removed">Content deleted</span>
    : <div style={{ whiteSpace: 'pre-wrap' }}>{request.message}{request.contact && <div><span className="badge">Contact: {request.contact}</span></div>}</div>;

  return <main className="profile">
    <Link className="back" href="/moderate">← &nbsp; Back to moderation</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <div className="panel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
      <div>
        <div className="eyebrow muted">Private requests · synthetic</div>
        <h2>Feedback, corrections and takedowns</h2>
        <p className="hint" style={{ margin: 0 }}>Exact private content, readable only here. Resolve or reject records the decision; Delete removes the private text for good, keeping only the non-content facts. Deciding on a takedown does not by itself remove a listing — use the review tools on the <Link href="/moderate">moderation dashboard</Link> for that.</p>
      </div>
    </div>
    <div className="counts">
      <div className="count"><strong>{counts.pending}</strong><span>Pending requests</span></div>
      <div className="count"><strong>{counts.decided}</strong><span>Resolved / rejected</span></div>
      <div className="count"><strong>{counts.purged}</strong><span>Content deleted</span></div>
      <div className="count"><strong>{counts.total}</strong><span>Ever received</span></div>
    </div>
    <div className="split">
      <section className="panel">
        <div className="eyebrow muted">Queue</div>
        <h2>Pending requests</h2>
        {pending.length === 0 && <p className="empty">No pending requests.</p>}
        {pending.length > 0 && <div className="table-scroll"><table className="queue">
          <thead><tr><th>Request</th><th>From</th><th>Private message</th><th>Decision</th></tr></thead>
          <tbody>
            {pending.map(request => <tr key={request.id}>
              <td>{KIND_LABELS[request.kind]}{targetCell(request)}<div className="num">{formatDate(request.submittedAt)}</div></td>
              <td>{request.submitterName}</td>
              <td>{messageCell(request)}</td>
              <td>
                <div className="actions">
                  <form action={decideIntakeAction}>
                    <input type="hidden" name="requestId" value={request.id}/>
                    <input type="hidden" name="decision" value="resolve"/>
                    <button type="submit">Resolve</button>
                  </form>
                  <form action={decideIntakeAction}>
                    <input type="hidden" name="requestId" value={request.id}/>
                    <input type="hidden" name="decision" value="reject"/>
                    <button className="button-ghost" type="submit">Reject</button>
                  </form>
                  <form action={purgeIntakeAction}>
                    <input type="hidden" name="requestId" value={request.id}/>
                    <button className="button-danger" type="submit">Delete content</button>
                  </form>
                </div>
              </td>
            </tr>)}
          </tbody>
        </table></div>}
      </section>
      <div className="side">
        <section className="panel">
          <div className="eyebrow muted">Decided &amp; deleted</div>
          <h2>Recent history</h2>
          {decided.length === 0 && <p className="empty">Nothing decided yet.</p>}
          {decided.slice(0, 20).map(request => <div key={request.id} style={{ marginBottom: 14, fontSize: 13 }}>
            <span className={`badge ${request.status === 'resolved' && !request.purgedAt ? 'verified' : 'removed'}`}>{request.purgedAt ? 'Deleted' : STATUS_LABELS[request.status]}</span>{' '}
            <b>{KIND_LABELS[request.kind]}</b>{request.targetKind === 'site' ? ' · the whole site' : ` · ${request.targetName}`}
            <div style={{ color: 'var(--ink-2)' }}>From {request.submitterName} · {formatDate(request.submittedAt)}
              {request.resolvedAt && <> · decided {formatDate(request.resolvedAt)}</>}</div>
            {request.purgedAt
              ? <div><span className="badge removed">Content deleted</span> <span style={{ color: 'var(--ink-2)' }}>{request.purgeReason === 'retention_cutoff' ? 'retention cutoff' : 'owner delete'} · {formatDate(request.purgedAt)}</span></div>
              : <div style={{ whiteSpace: 'pre-wrap' }}>{request.message}{request.contact && <div><span className="badge">Contact: {request.contact}</span></div>}</div>}
          </div>)}
        </section>
        <section className="panel">
          <div className="eyebrow muted">Audit trail · actions only</div>
          <h2>Request events</h2>
          <p className="hint">What happened and when — never anyone&apos;s words.</p>
          {events.length === 0 && <p className="empty">No events yet.</p>}
          {events.length > 0 && <div>
            {events.map(event => <div key={event.id} style={{ marginBottom: 12, fontSize: 13 }}>
              <div><span className="badge">{event.action}</span> request #{event.requestId}</div>
              <div style={{ color: 'var(--ink-2)' }}>{formatDate(event.actedAt)} · {event.actorName}</div>
            </div>)}
          </div>}
        </section>
      </div>
    </div>
  </main>;
}
