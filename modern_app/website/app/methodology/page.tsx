import Link from 'next/link';
import { canonical } from '../origin';
import { DIMENSION_BLURBS, DIMENSION_LABELS } from '../../labels';
import { CATEGORIES } from '../../../reviews/categories';

export const metadata = { title: 'Methodology · Synthetic Workflow Demo', alternates: { canonical: canonical('/methodology') } };
export const dynamic = 'force-dynamic';

// RR-29: the five dimensions render as a scannable two-column grid of mini-cards
// (one sentence each, from the same categories list every other surface reads),
// and the privacy threshold pulls out into a bordered callout so the
// five-contributor rule lands in three seconds.
export default function Methodology() {
  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    <section className="summary methodology">
      <div className="eyebrow muted">Candidate-first · synthetic workflow demo</div>
      <h1>Methodology</h1>
      <p>Recruiter Rankings aims to improve the recruiter–candidate experience through standardized quality signals and a safe right of reply. All firms, people and feedback in this demo are fictional.</p>
      <h2>Quality dimensions</h2>
      <p>The framework considers {CATEGORIES.length} aspects of candidate experience. Every submission scores the overall experience plus any dimensions the contributor experienced.</p>
      <div className="dim-grid">
        {CATEGORIES.map(category => <div className="dim-card" key={category.key}>
          <h3>{DIMENSION_LABELS[category.key]}</h3>
          <p>{DIMENSION_BLURBS[category.key]}</p>
        </div>)}
      </div>
      <h2>Privacy thresholds</h2>
      <div className="callout">
        <span className="callout-badge">5 distinct contributors</span>
        <p>Overall scores appear only when at least five distinct contributors have approved feedback for that target. Each category independently requires at least five distinct approved contributors who supplied that category. The threshold is applied on every public surface: directory, profile, company page, per-category cells, sitemap and JSON.</p>
      </div>
      <p>Removed, pending or quarantined feedback does not contribute. Individual reviews and contributor identities are not published, and submissions are structured only — no free text.</p>
      <h2>Moderation and safety</h2>
      <p>Submissions land pending until a moderator approves them. Moderators can remove any review, and quarantining a contributor blocks new submissions and removes all of their reviews from public aggregates until a moderator decides. Both directions are reversible and audit-logged. Bulk imports are moderator-only, validated row by row, land pending, and report rejected rows without importing them.</p>
      <h2>What this demo is not</h2>
      <p>The demo walkthrough is a fake development path for the walkthrough, never authentication. Real sign-in runs on LinkedIn through Clerk and is available here when it is configured; the fake path stays off unless the demo switch is explicitly on. Real candidate submissions beyond this synthetic set, recruiter claims on existing listings, safe replies and production hardening are planned.</p>
    </section>
  </main>;
}
