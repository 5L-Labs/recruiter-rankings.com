import { notFound } from 'next/navigation';
import { publicRecruiterProfile, firmContext } from '../../../listings';
import { quarterlyTrend } from '../../../../reviews/trends';
import { publishedReplies } from '../../../../reviews/replies';
import { ownerReplyPanel } from '../../../replies';
import { resolveAppSession } from '../../../app-auth';
import ProfileView from '../../profile';
import { canonical } from '../../origin';
import { bannerText } from '../../../banners';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return { alternates: { canonical: canonical(`/recruiter/${encodeURIComponent(slug)}`) } };
}

export default async function Page({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ submitted?: string; registered?: string; replied?: string; error?: string }> }) {
  const { slug } = await params;
  const query = await searchParams;
  // The profile, its trend, its replies and the session are independent reads; fetch
  // them in one round instead of four in sequence. The two follow-ups below need a
  // result from this round, so they wait for it.
  const [profile, trend, replies, user] = await Promise.all([
    publicRecruiterProfile(slug),
    quarterlyTrend('recruiter', slug),
    // RR-15: the public statement surface is the recruiter's own approved replies, with
    // no per-review anchor; the verified owner additionally gets their redacted panel.
    publishedReplies(slug),
    resolveAppSession(),
  ]);
  if (!profile) notFound();
  // RR-29 Profile Context: the firm behind the recruiter, when there is one —
  // an independent recruiter shows only the Flash Tips card.
  const [ownerPanel, context] = await Promise.all([
    user ? ownerReplyPanel(user, slug) : null,
    profile.meta?.firmId ? firmContext(profile.meta.firmId) : null,
  ]);
  return <>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    {query.submitted === '1' && !query.error && <div className="banner success">Thanks — your review is pending moderation.</div>}
    {query.registered === '1' && !query.error && <div className="banner success">Listing registered — a moderator now verifies ownership before it shows as verified.</div>}
    {query.replied === '1' && !query.error && <div className="banner success">Response sent — a moderator will review it before it appears on your profile.</div>}
    <ProfileView profile={profile} trend={trend} kind="Recruiter" url={canonical(`/recruiter/${encodeURIComponent(slug)}`)} user={user} submitKey={slug} replies={replies} ownerPanel={ownerPanel} slug={slug} context={context} />
  </>;
}
