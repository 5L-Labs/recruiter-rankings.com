import Link from 'next/link';
import { DIMENSION_LABELS } from '../labels';
import { DIMENSIONS } from '../../rr8/reviews';
import type { QuarterlyTrend } from '../../rr8/trends';
import type { PublishedReply } from '../../rr8/replies';
import { REPLY_KINDS, REPLY_KIND_LABELS } from '../../rr8/replies';
import type { PublicProfile } from '../listings';
import type { SessionUser } from '../session';
import type { OwnerPanel } from '../replies';
import { submitReplyAction } from '../actions';
import { TIPS, tipsForRole, pickTip } from '../flash-tips';

// Renders the public profile: identity always; the overall score, count and per-category
// cells only when the store has already applied the five-distinct-approved threshold.
// Below-threshold categories render as "not enough reviews yet" instead of disappearing,
// so qualifying profiles always show the full category picture. The quarterly
// trend follows the same standard per quarter cell, and the store withholds the whole
// series when publishing it would leave exactly one hidden group recoverable by
// subtraction — the profile then says so without revealing anything.
// RR-15: a verified owner's approved responses render profile-level ("Response from
// the recruiter") with no per-review anchor, because individual reviews are never
// public; the owner additionally sees a redacted panel of their listing's published
// feedback — only the quarter each review arrived in — with a reply form on each
// row, and only once the listing publishes at all.
export default function ProfileView({ profile, trend, kind, url, user, submitKey, replies, ownerPanel, slug }: {
  profile: PublicProfile;
  trend: QuarterlyTrend;
  kind: 'Recruiter' | 'Firm';
  url: string;
  user: SessionUser | null;
  submitKey: string;
  replies?: PublishedReply[];
  ownerPanel?: OwnerPanel | null;
  slug?: string;
}) {
  const meta = profile.meta;
  const submitHref = kind === 'Firm'
    ? `/submit?kind=firm&key=${encodeURIComponent(submitKey)}`
    : `/submit?kind=recruiter&key=${encodeURIComponent(submitKey)}`;
  // Signed-out visitors land on sign-in and come straight back to the review form.
  const reviewHref = user ? submitHref : `/signin?next=${encodeURIComponent(submitHref)}`;
  // RR-27: a fresh random tip on every render of the page.
  const tip = pickTip(tipsForRole(TIPS, user?.role));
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
          {kind === 'Recruiter' && (meta?.verification === 'linkedin'
            ? <span className="badge verified">VERIFIED OWNER</span>
            : meta?.verification === 'moderator'
              ? <span className="badge verified">Moderator Approved (No IDP)</span>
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
            <dl className="dimensions">{DIMENSIONS.map(dimension => {
              const average = profile.dimensions?.[dimension];
              return average === null || average === undefined
                ? <div key={dimension}><dt>{DIMENSION_LABELS[dimension]}</dt><dd className="pending">Not enough reviews yet</dd></div>
                : <div key={dimension}><dt>{DIMENSION_LABELS[dimension]}</dt><dd>{average.toFixed(1)} <small>/ 5</small></dd></div>;
            })}</dl>
            <div className="divider"/>
            <h3 className="breakdown-title">By quarter</h3>
            {trend === null
              ? <p style={{ color: 'var(--ink-2)', fontSize: 14, margin: '14px 0 0' }}>Not enough published quarters to show a trend yet.</p>
              : <dl className="dimensions">{trend.cells.map(cell =>
                  cell.average === null || cell.contributors === null
                    ? <div key={cell.label}><dt>{cell.label}</dt><dd className="pending">Not enough reviews yet</dd></div>
                    : <div key={cell.label}><dt>{cell.label}</dt><dd>{cell.average.toFixed(1)} <small>/ 5 · {cell.contributors} contributions</small></dd></div>)}</dl>}
          </>}
        {/* RR-15: the owner's own approved statements, rendered with no
            per-review anchor. There is no free text here either (the RR-20
            charter: none on any public surface): each statement is one of the
            three fixed response types, identical wording for every owner who
            picks it — so a statement can never quote, echo or identify the
            private experience it answers. */}
        {kind === 'Recruiter' && replies && replies.length > 0 && <>
          <div className="divider"/>
          <h3 className="breakdown-title">Response from the recruiter</h3>
          {replies.map(reply => <blockquote className="reply" key={`${reply.createdAt}-${reply.kind}`}>
            <p>{REPLY_KIND_LABELS[reply.kind]}</p>
            <footer>— {profile.displayName} · {reply.createdAt.slice(0, 10)}</footer>
          </blockquote>)}
          <p style={{ color: 'var(--ink-3)', fontSize: 11, margin: '10px 0 0' }}>Moderator-approved statements from the verified listing owner. Each statement is one of three fixed response types; responses never quote or reveal individual reviews.</p>
        </>}
        {/* The prominent review call to action: reviewers go straight to the form;
            everyone else signs in first and lands back on the same form. */}
        {user?.role === 'candidate'
          ? <p style={{ marginTop: 20 }}><Link className="button-primary" href={submitHref}>Review this {kind.toLowerCase()} →</Link></p>
          : !user
            ? <p style={{ marginTop: 20 }}><Link className="button-primary" href={reviewHref}>Review this {kind.toLowerCase()} →</Link></p>
            : null}
      </section>
      {/* RR-27 Flash Tips: one random, true tip per page view, audience-filtered —
          recruiters see recruiter and both tips, everyone else candidate and both.
          The tips live in rr20-demo/flash-tips.json, a plain file a non-developer
          can edit; the loader validates it at import time, so a malformed file
          fails the build rather than the page. */}
      <aside className="aside">
        <div className="aside-icon">⌁</div>
        <div className="eyebrow muted">FLASH TIPS</div>
        <h3>How this site works.</h3>
        <p>{tip ? tip.text : ''}</p>
        <div className="aside-bottom">ANOTHER TIP ON YOUR NEXT VISIT <span>↻</span></div>
      </aside>
    </div>
    {/* RR-15 owner panel: the verified owner sees the published feedback about their
        listing reduced to the quarter each review arrived in — a rating, an exact
        date, an outcome or a recommendation would identify its contributor to the
        subject, so none of those are shown. Quarters holding fewer than five
        published reviews fold into one "Other quarters" bucket, and each row carries an
        opaque form reference (never a review id: element ids stay positional and
        the React key never reaches the DOM); rows are ordered by quarter then id,
        never by the review date, so row alignment cannot be matched against
        placement records. Below the publication threshold the panel shows
        nothing at all. Sign-in alone, or a verified claim on a different listing,
        never renders this. */}
    {ownerPanel && <section className="panel owner-panel">
      <div className="eyebrow muted">YOUR LISTING · RIGHT OF REPLY</div>
      <h2>Respond to your feedback</h2>
      <p className="hint">Feedback about your listing publishes in aggregate once at least five distinct approved contributors exist. You see the quarter each published review arrived in — never who wrote it, what they scored, or when exactly. A response is one of three fixed statements, waits for a moderator, and appears on your profile without linking any individual review. Anything more you want to say to the moderators goes through <Link href="/feedback">private feedback</Link>.</p>
      {ownerPanel.repliesPending > 0 && <p><span className="badge pending">{ownerPanel.repliesPending} RESPONSE{ownerPanel.repliesPending === 1 ? '' : 'S'} WAITING FOR MODERATION</span></p>}
      {!ownerPanel.publishes && <p className="empty">Your listing does not publish feedback yet — the privacy threshold is at least five distinct approved contributors. Reply slots open here once it publishes; a response you already sent waits in the moderation queue meanwhile.</p>}
      {ownerPanel.reviews.map((review, index) => <div className="owner-review" key={review.token}>
        <div className="owner-review-head">
          <span className="badge">PUBLISHED FEEDBACK · {review.quarter}</span>
        </div>
        {review.replies.map(reply => <div className="owner-reply" key={reply.replyId}>
          <p className="reply-quote">“{REPLY_KIND_LABELS[reply.kind]}”</p>
          {reply.status === 'pending' && <span className="badge pending">PENDING MODERATION</span>}
          {reply.status === 'approved' && <span className="badge verified">PUBLIC ON YOUR PROFILE</span>}
          {reply.status === 'hidden' && <span className="badge hidden">HIDDEN BY MODERATION</span>}
          {reply.status === 'removed' && <span className="badge removed">REMOVED BY MODERATION</span>}
        </div>)}
        {!review.replies.some(reply => reply.status !== 'removed') && <form className="mini-form" action={submitReplyAction}>
          <input type="hidden" name="token" value={review.token}/>
          <input type="hidden" name="slug" value={slug}/>
          <div className="field" style={{ flex: '1 1 260px', margin: 0 }}>
            <label htmlFor={`reply-${index}`}>YOUR RESPONSE</label>
            <select id={`reply-${index}`} name="kind" required defaultValue="">
              <option value="" disabled>Pick one…</option>
              {REPLY_KINDS.map(replyKind => <option key={replyKind} value={replyKind}>{REPLY_KIND_LABELS[replyKind]}</option>)}
            </select>
          </div>
          <button type="submit" className="button-primary">Send response</button>
        </form>}
      </div>)}
    </section>}
  </main>;
}
