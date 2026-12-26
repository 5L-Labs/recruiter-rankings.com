import { notFound } from 'next/navigation';
import { publicRecruiterProfile, firmContext } from '../../../listings';
import { quarterlyTrend } from '../../../../reviews/trends';
import { publishedReplies } from '../../../../reviews/replies';
import { ownerReplyPanel } from '../../../replies';
import { resolveAppSession } from '../../../app-auth';
import ProfileView from '../../profile';
import { canonical } from '../../origin';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return { alternates: { canonical: canonical(`/recruiter/${encodeURIComponent(slug)}`) } };
}

export default async function Page({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ submitted?: string; registered?: string; replied?: string; error?: string }> }) {
  const { slug } = await params;
  const query = await searchParams;
  const profile = await publicRecruiterProfile(slug);
  if (!profile) notFound();
  const trend = await quarterlyTrend('recruiter', slug);
  // RR-15: the public statement surface is the recruiter's own approved replies, with
  // no per-review anchor; the verified owner additionally gets their redacted panel.
  const replies = await publishedReplies(slug);
  const user = await resolveAppSession();
  const ownerPanel = user ? await ownerReplyPanel(user, slug) : null;
  // RR-29 Profile Context: the firm behind the recruiter, when there is one —
  // an independent recruiter shows only the Flash Tips card.
  const context = profile.meta?.firmId ? await firmContext(profile.meta.firmId) : null;
  return <>
    {query.error && <div className="banner error">{query.error}</div>}
    {query.submitted === '1' && !query.error && <div className="banner success">Thanks — your review is pending moderation.</div>}
    {query.registered === '1' && !query.error && <div className="banner success">Listing registered — a moderator now verifies ownership before it shows as verified.</div>}
    {query.replied === '1' && !query.error && <div className="banner success">Response sent — a moderator will review it before it appears on your profile.</div>}
    <ProfileView profile={profile} trend={trend} kind="Recruiter" url={canonical(`/recruiter/${encodeURIComponent(slug)}`)} user={user} submitKey={slug} replies={replies} ownerPanel={ownerPanel} slug={slug} context={context} />
  </>;
}
