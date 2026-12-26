import Link from 'next/link';
import Avatar from './avatar';
import Star from './star';
import { DIMENSION_LABELS } from '../labels';
import { DIMENSIONS } from '../../reviews/reviews';
import { splitPublishedRows, profileSubtitle, type ProfileContext } from '../listings';
import type { QuarterlyTrend } from '../../reviews/trends';
import type { PublishedReply } from '../../reviews/replies';
import { REPLY_KINDS, REPLY_KIND_LABELS } from '../../reviews/replies';
import type { PublicProfile } from '../listings';
import type { SessionUser } from '../session';
import type { OwnerPanel } from '../replies';
import { submitReplyAction } from '../actions';
import { TIPS, tipsForRole, pickTip } from '../flash-tips';

// RR-30: "Goldner and Sons'" not "Goldner and Sons's" — names ending in s take
// the bare apostrophe.
const possessive = (name: string) => `${name}'${name.endsWith('s') ? '' : 's'}`;

// Renders the public profile: identity always; the overall score, count and per-category
// cells only when the store has already applied the five-distinct-approved threshold.
// RR-29: only the category and quarter cells that publish on their own render, each
// with its score on a subtle terracotta bar; the hidden rest folds into one calm
// sentence that never counts them. The quarterly trend follows the same standard per
// quarter cell, and the store withholds the whole series when publishing it would
// leave exactly one hidden group recoverable by subtraction — the profile then says
// so without revealing anything.
// RR-15: a verified owner's approved responses render profile-level ("Response from
// the recruiter") with no per-review anchor, because individual reviews are never
// public; the owner additionally sees a redacted panel of their listing's published
// feedback — only the quarter each review arrived in — with a reply form on each
// row, and only once the listing publishes at all.
export default function ProfileView({ profile, trend, kind, url, user, submitKey, replies, ownerPanel, slug, context }: {
  profile: PublicProfile;
  trend: QuarterlyTrend;
  kind: 'Recruiter' | 'Firm';
  url: string;
  user: SessionUser | null;
  submitKey: string;
  replies?: PublishedReply[];
  ownerPanel?: OwnerPanel | null;
  slug?: string;
  context?: ProfileContext | null;
}) {
  const meta = profile.meta;
  const submitHref = kind === 'Firm'
    ? `/submit?kind=firm&key=${encodeURIComponent(submitKey)}`
    : `/submit?kind=recruiter&key=${encodeURIComponent(submitKey)}`;
  // Signed-out visitors land on sign-in and come straight back to the review form.
  const reviewHref = user ? submitHref : `/signin?next=${encodeURIComponent(submitHref)}`;
  // The private intake form preselects this listing from the packed reference.
  const feedbackHref = `/feedback?reference=${encodeURIComponent(kind === 'Firm' ? `firm:${submitKey}` : `recruiter:${submitKey}`)}`;
  // RR-27: a fresh random tip on every render of the page.
  const tip = pickTip(tipsForRole(TIPS, user?.role));
  const data = { '@context': 'https://schema.org', '@type': kind === 'Firm' ? 'Organization' : 'Person', name: profile.displayName, url,
    ...(profile.average !== undefined && profile.count !== undefined
      ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: profile.average, ratingCount: profile.count, bestRating: 5, worstRating: 1 } }
      : {}) };
  // RR-29 published-only rows: each rendering row carries its published average;
  // hasHidden folds every suppressed cell into one sentence below the rows.
  const categoryRows = splitPublishedRows(DIMENSIONS, dimension => profile.dimensions?.[dimension] ?? null);
  const quarterRows = trend === null
    ? { published: [], hasHidden: false }
    : splitPublishedRows(trend.cells, cell => (cell.average === null || cell.contributors === null ? null : cell.average));
  return <main className="profile">
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }} />
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    <section className="profile-head">
      <Avatar name={profile.displayName} kind={kind === 'Firm' ? 'firm' : 'recruiter'} large/>
      <div>
        <div className="eyebrow muted">{kind} profile <span>· synthetic</span></div>
        <h1>{profile.displayName}</h1>
        {/* RR-32: the subtitle names the firm a linked recruiter works for
            ("Recruiter at 5L Labs · APAC"); "Independent recruiter" only when
            there is no firm. The synthetic disclosure lives in the eyebrow
            directly above, not on this line. */}
        <p>{profileSubtitle(kind, meta)}</p>
        <p style={{ margin: '8px 0 0' }}>
          {kind === 'Recruiter' && (meta?.verification === 'linkedin'
            ? <span className="badge verified">Verified owner</span>
            : meta?.verification === 'moderator'
              ? <span className="badge verified">Moderator Approved (No IDP)</span>
              : <span className="badge">Unclaimed profile</span>)}
          {kind === 'Recruiter' && meta?.companyName && meta?.firmId && <> <Link className="badge" href={`/firm/${meta.firmId}`}>{meta.companyName} ↗</Link></>}
        </p>
        {/* The quiet path into private intake: the feedback form preselects this
            listing from the reference, ready for a correction or takedown. */}
        <p style={{ margin: '6px 0 0' }}><Link className="report-link" href={feedbackHref}>Something wrong with this listing? Send a private note →</Link></p>
      </div>
    </section>
    <div className="profile-grid">
      <section className="summary">
        <div className="eyebrow muted">Candidate experience</div>
        <h2>At a glance</h2>
        {profile.average === undefined
          ? <div className="not-enough"><span>✳</span><h3>Getting the full picture</h3><p>Aggregate scores appear once 5 distinct approved contributors have rated this {kind === 'Firm' ? 'firm' : 'recruiter'}.</p></div>
          : <>
            <div className="overall">
              <Star size={34}/>
              <strong>{profile.average.toFixed(1)}</strong>
              <div className="overall-copy"><span>Overall score</span><p>out of 5 · {profile.count} {profile.count === 1 ? 'review' : 'reviews'}</p></div>
            </div>
            {/* RR-30: when neither a category nor a quarter publishes on its own,
                both headings fold into one "Detailed breakdowns" heading and the
                calm threshold sentence — no empty "By category" stacked above an
                equally empty "By quarter". */}
            {categoryRows.published.length === 0 && quarterRows.published.length === 0
              ? <>
                  <div className="divider"/>
                  <h3 className="breakdown-title">Detailed breakdowns</h3>
                  <p className="summary-line">Detailed category and quarterly breakdowns appear once at least 5 candidates rate each area.</p>
                </>
              : <>
                  <div className="divider"/>
                  <h3 className="breakdown-title">By category</h3>
                  <dl className="dimensions">{categoryRows.published.map(dimension => {
                    const average = profile.dimensions?.[dimension];
                    return <div className="dim-row" key={dimension}>
                      <div className="dim-head"><dt>{DIMENSION_LABELS[dimension]}</dt><dd>{average?.toFixed(1)} <small>/ 5</small></dd></div>
                      <div className="bar" aria-hidden="true"><span style={{ width: `${((average ?? 0) / 5) * 100}%` }}/></div>
                    </div>;
                  })}</dl>
                  <div className="divider"/>
                  <h3 className="breakdown-title">By quarter</h3>
                  {trend === null
                    ? <p className="summary-line" style={{ margin: '14px 0 0' }}>Not enough published quarters to show a trend yet.</p>
                    : <dl className="dimensions">{quarterRows.published.map(cell => <div className="dim-row" key={cell.label}>
                        <div className="dim-head"><dt>{cell.label}</dt><dd>{cell.average?.toFixed(1)} <small>/ 5 · {cell.contributors} {cell.contributors === 1 ? 'review' : 'reviews'}</small></dd></div>
                        <div className="bar" aria-hidden="true"><span style={{ width: `${((cell.average ?? 0) / 5) * 100}%` }}/></div>
                      </div>)}</dl>}
                  {/* One calm sentence covers every suppressed cell in both sections and
                      never says how many are hidden. */}
                  {(categoryRows.hasHidden || quarterRows.hasHidden) &&
                    <p className="summary-line">Detailed category and quarterly breakdowns appear once at least 5 candidates rate each area.</p>}
                </>}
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
      <aside className="aside-col">
        {/* RR-29 Profile Context: the calm card above the Flash Tips — the firm
            behind a recruiter (with its own published score, never a hidden one),
            or a firm's listed roster. The privacy note explains the threshold the
            profile itself stands on. */}
        {context?.type === 'firm' && <section className="context-card">
          <span className="eyebrow muted">Profile context</span>
          <h3>Works at {context.name}</h3>
          <p>Reviews about this recruiter also roll up into {context.name}, which carries its own score once enough candidates have rated the firm itself or its recruiters.</p>
          {/* RR-32: the link text and the firm's score share one flex row —
              name left, score right — so they never collide on a narrow card. */}
          <Link className="context-link" href={`/firm/${context.firmId}`}>
            <span className="context-pair">
              View {possessive(context.name)} profile ↗
              {context.average !== undefined && context.count !== undefined &&
                <span className="context-score"><Star size={13}/>{context.average.toFixed(1)} / 5 · {context.count} {context.count === 1 ? 'review' : 'reviews'}</span>}
            </span>
          </Link>
          <p className="context-note">Scores appear on a profile only after five distinct approved contributors have rated it — a quiet page means thin data, not a clean record.</p>
        </section>}
        {context?.type === 'roster' && <section className="context-card">
          <span className="eyebrow muted">Profile context</span>
          <h3>{context.total} {context.total === 1 ? 'recruiter' : 'recruiters'} listed</h3>
          {/* RR-30: the roster names read as links; a score appears only when the
              store already publishes it, so a quiet name never hints at one. */}
          <div className="context-roster">{context.recruiters.map(recruiter => <Link className="context-link" key={recruiter.slug} href={`/recruiter/${recruiter.slug}`}>
            {recruiter.name}
            {recruiter.average !== undefined && recruiter.count !== undefined &&
              <span className="context-score"><Star size={13}/>{recruiter.average.toFixed(1)} / 5 · {recruiter.count} {recruiter.count === 1 ? 'review' : 'reviews'}</span>}
          </Link>)}</div>
          <p>Each recruiter on this firm&apos;s roster carries their own score. The firm page folds reviews of those recruiters — and of the firm itself — into one shared picture once enough candidates have weighed in.</p>
          <Link className="context-link" href="/methodology">How scoring works ↗</Link>
          <p className="context-note">Scores appear on a profile only after five distinct approved contributors have rated it — a quiet page means thin data, not a clean record.</p>
        </section>}
        {/* RR-27 Flash Tips: one random, true tip per page view, audience-filtered —
          recruiters see recruiter and both tips, everyone else candidate and both.
          The tips live in website/flash-tips.json, a plain file a non-developer
          can edit; the loader validates it at import time, so a malformed file
          fails the build rather than the page. */}
        <div className="aside">
          <div className="aside-icon">⌁</div>
          <div className="eyebrow muted">Flash tips</div>
          <h3>How this site works.</h3>
          <p>{tip ? tip.text : ''}</p>
          <div className="aside-bottom">Another tip on your next visit <span>↻</span></div>
        </div>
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
      <div className="eyebrow muted">Your listing · right of reply</div>
      <h2>Respond to your feedback</h2>
      <p className="hint">Feedback about your listing publishes in aggregate once at least five distinct approved contributors exist. You see the quarter each published review arrived in — never who wrote it, what they scored, or when exactly. A response is one of three fixed statements, waits for a moderator, and appears on your profile without linking any individual review. Anything more you want to say to the moderators goes through <Link href="/feedback">private feedback</Link>.</p>
      {ownerPanel.repliesPending > 0 && <p><span className="badge pending">{ownerPanel.repliesPending} {ownerPanel.repliesPending === 1 ? 'response' : 'responses'} waiting for moderation</span></p>}
      {!ownerPanel.publishes && <p className="empty">Your listing does not publish feedback yet — the privacy threshold is at least five distinct approved contributors. Reply slots open here once it publishes; a response you already sent waits in the moderation queue meanwhile.</p>}
      {ownerPanel.reviews.map((review, index) => <div className="owner-review" key={review.token}>
        <div className="owner-review-head">
          <span className="badge">Published feedback · {review.quarter}</span>
        </div>
        {review.replies.map(reply => <div className="owner-reply" key={reply.replyId}>
          <p className="reply-quote">“{REPLY_KIND_LABELS[reply.kind]}”</p>
          {reply.status === 'pending' && <span className="badge pending">Pending moderation</span>}
          {reply.status === 'approved' && <span className="badge verified">Public on your profile</span>}
          {reply.status === 'hidden' && <span className="badge hidden">Hidden by moderation</span>}
          {reply.status === 'removed' && <span className="badge removed">Removed by moderator</span>}
        </div>)}
        {!review.replies.some(reply => reply.status !== 'removed') && <form className="mini-form" action={submitReplyAction}>
          <input type="hidden" name="token" value={review.token}/>
          <input type="hidden" name="slug" value={slug}/>
          <div className="field" style={{ flex: '1 1 260px', margin: 0 }}>
            <label htmlFor={`reply-${index}`}>Your response</label>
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
