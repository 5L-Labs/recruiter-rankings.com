import Link from 'next/link';
import { canonical } from '../origin';
import { DIMENSION_LABELS } from '../../labels';
import { CATEGORIES } from '../../../rr8/categories';

export const metadata = { title: 'Methodology · Synthetic Workflow Demo', alternates: { canonical: canonical('/methodology') } };
export const dynamic = 'force-dynamic';

export default function Methodology() {
  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    <section className="summary methodology">
      <div className="eyebrow muted">CANDIDATE-FIRST · SYNTHETIC WORKFLOW DEMO</div>
      <h1>Methodology</h1>
      <p>Recruiter Rankings aims to improve the recruiter–candidate experience through standardized quality signals and a safe right of reply. All firms, people and feedback in this demo are fictional.</p>
      <h2>Quality dimensions</h2>
      <p>The framework considers {CATEGORIES.length} aspects of candidate experience. Every submission scores the overall experience plus any dimensions the contributor experienced.</p>
      <ul>{Object.values(DIMENSION_LABELS).map(dimension => <li key={dimension}>{dimension}</li>)}</ul>
      <h2>Privacy thresholds</h2>
      <p>Overall scores appear only when at least five distinct contributors have approved feedback for that target. Each category independently requires at least five distinct approved contributors who supplied that category. The threshold is applied on every public surface: directory, profile, company page, per-category cells, sitemap and JSON.</p>
      <p>Removed, pending or quarantined feedback does not contribute. Individual reviews and contributor identities are not published, and submissions are structured only — no free text.</p>
      <h2>Moderation and safety</h2>
      <p>Submissions land pending until a moderator approves them. Moderators can remove any review, and quarantining a contributor blocks new submissions and removes all of their reviews from public aggregates until a moderator decides. Both directions are reversible and audit-logged. Bulk imports are moderator-only, validated row by row, land pending, and report rejected rows without importing them.</p>
      <h2>What this demo is not</h2>
      <p>Sign-in is a fake development path for the walkthrough, not authentication. Real candidate submissions, LinkedIn sign-in with Clerk, recruiter claims on existing listings, safe replies and production hardening are planned — not available or verified here.</p>
    </section>
  </main>;
}
