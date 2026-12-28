import Link from 'next/link';
import { appAuthStatus, resolveAppSession, isAppOwnerModerator } from '../../app-auth';
import { dashboardCounts, pendingReviews, publishedReviews, contributorsOverview, quarantineHistory, recentActions } from '../../moderation';
import { replyQueue } from '../../replies';
import { REPLY_KIND_LABELS } from '../../../reviews/replies';
import { pendingClaims } from '../../claims';
import { DIMENSION_LABELS, OUTCOME_LABELS } from '../../labels';
import { moderateReviewAction, decideClaimAction, quarantineAction, liftQuarantineAction, moderateReplyAction } from '../../actions';
import { canonical } from '../origin';
import { bannerText } from '../../banners';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Moderation · Synthetic Workflow Demo', robots: { index: false, follow: false }, alternates: { canonical: canonical('/moderate') } };

const formatDate = (value: Date) => value.toISOString().slice(0, 16).replace('T', ' ');

export default async function Moderate({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const query = await searchParams;
  const auth = appAuthStatus();
  const user = await resolveAppSession();
  const denial = auth.clerk
    ? <>Sign in with the one configured owner Clerk account to open the moderation dashboard{auth.demo ? '; the demo owner can also use the moderation token' : ''}. Everyone else is refused.</>
    : <><Link href="/signin">Owner sign-in</Link> (moderation token) is required to open the moderation dashboard.</>;
  if (!user || !(await isAppOwnerModerator(user))) return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <section className="panel"><div className="eyebrow muted">Moderation</div>
      <h2>Owner moderation only</h2>
      <p className="hint">{denial}</p></section>
  </main>;

  const [counts, queue, published, claims, contributors, quarantines, actions, replies] = await Promise.all([
    dashboardCounts(), pendingReviews(), publishedReviews(), pendingClaims(), contributorsOverview(), quarantineHistory(), recentActions(), replyQueue(),
  ]);

  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    <div className="panel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
      <div>
        <div className="eyebrow muted">Moderation dashboard · synthetic</div>
        <h2>Moderation</h2>
        <p className="hint" style={{ margin: 0 }}>Approve or remove pending reviews, verify ownership claims, quarantine contributors, <Link href="/moderate/bulk">bulk-import synthetic reviews</Link>, and <Link href="/moderate/feedback">triage private feedback, corrections and takedowns</Link>.</p>
      </div>
    </div>
    <div className="counts">
      <div className="count"><strong>{counts.pendingReviews}</strong><span>Pending reviews</span></div>
      <div className="count"><strong>{counts.submissions24h}</strong><span>Submissions · last 24h</span></div>
      <div className="count"><strong>{counts.claimsBacklog}</strong><span>Ownership claims waiting</span></div>
      <div className="count"><strong>{counts.activeQuarantines}</strong><span>Active quarantines</span></div>
      <div className="count"><strong>{counts.hiddenReplies}</strong><span>Hidden recruiter responses</span></div>
    </div>
    <div className="split">
      <div className="side">
        <section className="panel">
          <div className="eyebrow muted">Queue</div>
          <h2>Pending reviews</h2>
          <p className="hint">Approving publishes the aggregate only when the five-distinct-approved threshold is met; removing is permanent for that review.</p>
          {queue.length === 0 && <p className="empty">No pending reviews.</p>}
          {queue.length > 0 && <div className="table-scroll"><table className="queue">
            <thead><tr><th>Contributor</th><th>Target</th><th>Experience</th><th>Decision</th></tr></thead>
            <tbody>
              {queue.map(review => <tr key={review.id}>
                <td>{review.contributorName}{review.importBatchId && <div><span className="badge pending">Bulk #{review.importBatchId}</span></div>}</td>
                <td>{review.targetKind === 'recruiter' ? 'Recruiter' : 'Firm'}<div><b>{review.targetName}</b></div></td>
                <td>
                  <span className="score">{review.rating} / 5</span>
                  {review.occurredAt && <div>{review.occurredAt}</div>}
                  {review.outcome && <div>{OUTCOME_LABELS[review.outcome as keyof typeof OUTCOME_LABELS] ?? review.outcome}</div>}
                  {review.wouldRecommend !== null && <div>{review.wouldRecommend ? 'Would recommend' : 'Would not recommend'}</div>}
                  {Object.keys(review.dimensions).length > 0 && <ul className="dims-list">
                    {Object.entries(review.dimensions).map(([dimension, score]) =>
                      <li key={dimension}><b>{score}</b> {DIMENSION_LABELS[dimension as keyof typeof DIMENSION_LABELS] ?? dimension}</li>)}
                  </ul>}
                </td>
                <td>
                  <div className="actions">
                    <form action={moderateReviewAction}>
                      <input type="hidden" name="reviewId" value={review.id}/>
                      <input type="hidden" name="decision" value="approve"/>
                      <button type="submit">Approve</button>
                    </form>
                    <form action={moderateReviewAction}>
                      <input type="hidden" name="reviewId" value={review.id}/>
                      <input type="hidden" name="decision" value="remove"/>
                      <button className="button-danger" type="submit">Remove</button>
                    </form>
                  </div>
                </td>
              </tr>)}
            </tbody>
          </table></div>}
        </section>
        <section className="panel">
          <div className="eyebrow muted">Published reviews</div>
          <h2>Take one down</h2>
          <p className="hint">Removing a published review pulls it out of public aggregates immediately; if the target drops below the five-distinct-contributor threshold, its scores disappear everywhere.</p>
          {published.length === 0 && <p className="empty">No published reviews.</p>}
          {published.length > 0 && <div className="table-scroll"><table className="queue">
            <thead><tr><th>Contributor</th><th>Target</th><th>Experience</th><th>Decision</th></tr></thead>
            <tbody>
              {published.map(review => <tr key={review.id}>
                <td>{review.contributorName}{review.importBatchId && <div><span className="badge pending">Bulk #{review.importBatchId}</span></div>}</td>
                <td>{review.targetKind === 'recruiter' ? 'Recruiter' : 'Firm'}<div><b>{review.targetName}</b></div></td>
                <td>
                  <span className="score">{review.rating} / 5</span>
                  {review.occurredAt && <div>{review.occurredAt}</div>}
                  {review.outcome && <div>{OUTCOME_LABELS[review.outcome as keyof typeof OUTCOME_LABELS] ?? review.outcome}</div>}
                </td>
                <td>
                  <form action={moderateReviewAction}>
                    <input type="hidden" name="reviewId" value={review.id}/>
                    <input type="hidden" name="decision" value="remove"/>
                    <button className="button-danger" type="submit">Remove</button>
                  </form>
                </td>
              </tr>)}
            </tbody>
          </table></div>}
        </section>
      </div>
      <div className="side">
        <section className="panel">
          <div className="eyebrow muted">Ownership claims</div>
          <h2>Verify listings</h2>
          <p className="hint">Sign-in alone is not proof of ownership. Approve a claim to mark the listing verified.</p>
          {claims.length === 0 && <p className="empty">No claims waiting.</p>}
          {claims.map(claim => <div key={claim.claimId} style={{ borderBottom: '1px solid var(--line)', padding: '10px 0' }}>
            <b>{claim.recruiterName}</b> — claimed by {claim.claimantName} {claim.identityProvider === 'linkedin'
              ? <span className="badge verified">LinkedIn IDP</span>
              : <span className="badge">No IDP</span>}
            <div className="actions" style={{ marginTop: 8 }}>
              <form action={decideClaimAction}>
                <input type="hidden" name="claimId" value={claim.claimId}/>
                <input type="hidden" name="decision" value="approve"/>
                <button type="submit">Approve</button>
              </form>
              <form action={decideClaimAction}>
                <input type="hidden" name="claimId" value={claim.claimId}/>
                <input type="hidden" name="decision" value="reject"/>
                <button className="button-ghost" type="submit">Reject</button>
              </form>
            </div>
          </div>)}
        </section>
        <section className="panel">
          <div className="eyebrow muted">Right of reply</div>
          <h2>Recruiter responses</h2>
          <p className="hint">Verified listing owners can respond to approved feedback, and a response is one of three fixed types — there is no free text, so a response can never quote or identify a private experience. It is pending until approved, publishes only on the profile (never linked to an individual review), hides or removes reversibly, and every decision is logged below in the audit trail. Owners never see a review&apos;s details — only the quarter it arrived in — so judge whether the chosen type fairly answers the feedback.</p>
          {replies.length === 0 && <p className="empty">No recruiter responses yet.</p>}
          {/* Stacked rows, like the ownership-claims panel above: the narrow .side column
              crushes a four-column table at every desktop width. */}
          {replies.map(reply => <div key={reply.replyId} style={{ borderBottom: '1px solid var(--line)', padding: '10px 0' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
              <span><b>{reply.authorName}</b> · <b><Link href={`/recruiter/${reply.listingSlug}`}>{reply.listingName} ↗</Link></b></span>
              <span>
                {reply.status === 'pending' && <span className="badge pending">Pending</span>}
                {reply.status === 'approved' && <span className="badge verified">Public</span>}
                {reply.status === 'hidden' && <span className="badge hidden">Hidden</span>}
              </span>
            </div>
            <p className="reply-quote" style={{ margin: '8px 0' }}>“{REPLY_KIND_LABELS[reply.kind]}”</p>
            {reply.reviewStatus !== 'approved' && <div style={{ marginBottom: 8 }}><span className="badge">Feedback {reply.reviewStatus} — not public</span></div>}
            <div className="actions">
              {reply.status === 'pending' && <form action={moderateReplyAction}>
                <input type="hidden" name="replyId" value={reply.replyId}/>
                <input type="hidden" name="decision" value="approve"/>
                <button type="submit">Approve</button>
              </form>}
              {reply.status === 'approved' && <form action={moderateReplyAction}>
                <input type="hidden" name="replyId" value={reply.replyId}/>
                <input type="hidden" name="decision" value="hide"/>
                <button type="submit">Hide</button>
              </form>}
              {reply.status === 'hidden' && <form action={moderateReplyAction}>
                <input type="hidden" name="replyId" value={reply.replyId}/>
                <input type="hidden" name="decision" value="unhide"/>
                <button type="submit">Unhide</button>
              </form>}
              <form action={moderateReplyAction}>
                <input type="hidden" name="replyId" value={reply.replyId}/>
                <input type="hidden" name="decision" value="remove"/>
                <button className="button-danger" type="submit">Remove</button>
              </form>
            </div>
          </div>)}
        </section>
        <section className="panel">
          <div className="eyebrow muted">Quarantine</div>
          <h2>Contributors</h2>
          <p className="hint">Quarantining blocks new submissions and pulls all of that contributor&apos;s reviews out of public aggregates until a moderator decides. It is reversible and audit-logged; lifting does not re-approve their reviews automatically.</p>
          <form className="mini-form" action={quarantineAction}>
            <div className="field">
              <label htmlFor="userId">Contributor</label>
              <select id="userId" name="userId" required defaultValue="">
                <option value="" disabled>Pick a contributor…</option>
                {contributors.map(contributor => <option key={contributor.userId} value={contributor.userId}>
                  {contributor.displayName} ({contributor.reviewCount} reviews{contributor.quarantined ? ', quarantined' : ''})
                </option>)}
              </select>
            </div>
            <div className="field" style={{ flex: '2 1 240px' }}>
              <label htmlFor="reason">Reason</label>
              <input id="reason" name="reason" required maxLength={300} placeholder="Why quarantine them?"/>
            </div>
            <button className="button-danger" type="submit">Quarantine</button>
          </form>
          <div className="table-scroll sm"><table className="queue">
            <tbody>
              {contributors.filter(contributor => contributor.quarantined).map(contributor => <tr key={contributor.userId}>
                <td><span className="badge quarantined">Quarantined</span> {contributor.displayName}<div style={{ color: 'var(--danger)' }}>{contributor.reason}</div></td>
                <td><form action={liftQuarantineAction}>
                  <input type="hidden" name="userId" value={contributor.userId}/>
                  <button className="button-ghost" type="submit">Lift</button>
                </form></td>
              </tr>)}
            </tbody>
          </table></div>
        </section>
      </div>
    </div>
    <div className="split">
      <section className="panel">
        <div className="eyebrow muted">Quarantine history</div>
        <h2>Every quarantine, reversible and logged</h2>
        {quarantines.length === 0 && <p className="empty">No quarantines yet.</p>}
        {quarantines.length > 0 && <div className="table-scroll"><table className="queue">
          <thead><tr><th>Contributor</th><th>Reason</th><th>Quarantined</th><th>Lifted</th></tr></thead>
          <tbody>
            {quarantines.map(row => <tr key={`${row.userId}-${row.quarantinedAt.toISOString()}`}>
              <td>{row.userName}</td>
              <td>{row.reason}<div style={{ color: 'var(--ink-3)' }}>by {row.quarantinedBy}</div></td>
              <td className="num">{formatDate(row.quarantinedAt)}</td>
              <td>{row.liftedAt ? <>{formatDate(row.liftedAt)}<div style={{ color: 'var(--ink-3)' }}>by {row.liftedBy}</div></> : <span className="badge quarantined">Active</span>}</td>
            </tr>)}
          </tbody>
        </table></div>}
      </section>
      <section className="panel">
        <div className="eyebrow muted">Audit log</div>
        <h2>Recent actions</h2>
        {actions.length === 0 && <p className="empty">Nothing logged yet.</p>}
        {/* Stacked rows, like the other panels in this ~210px column: a two-column table
            here splits action names like reply_approve mid-word at desktop widths. */}
        {actions.map(entry => <div key={entry.id} style={{ borderBottom: '1px solid var(--line)', padding: '8px 0' }}>
          <b>{entry.action}</b>
          <div style={{ color: 'var(--ink-3)' }}>{formatDate(entry.createdAt)} · {entry.actorName} · {entry.subjectType} #{entry.subjectId}</div>
        </div>)}
      </section>
    </div>
  </main>;
}
