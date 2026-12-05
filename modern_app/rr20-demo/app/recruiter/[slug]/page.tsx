import { notFound } from 'next/navigation';
import { cookies } from 'next/headers';
import { publicRecruiterProfile } from '../../../listings';
import { SESSION_COOKIE, resolveSession } from '../../../session';
import ProfileView from '../../profile';
import { canonical } from '../../origin';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return { alternates: { canonical: canonical(`/recruiter/${encodeURIComponent(slug)}`) } };
}

export default async function Page({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ submitted?: string; registered?: string; error?: string }> }) {
  const { slug } = await params;
  const query = await searchParams;
  const profile = await publicRecruiterProfile(slug);
  if (!profile) notFound();
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  return <>
    {query.error && <div className="banner error">{query.error}</div>}
    {query.submitted === '1' && !query.error && <div className="banner success">Thanks — your review is pending moderation.</div>}
    {query.registered === '1' && !query.error && <div className="banner success">Listing registered — a moderator now verifies ownership before it shows as verified.</div>}
    <ProfileView profile={profile} kind="Recruiter" url={canonical(`/recruiter/${encodeURIComponent(slug)}`)} user={user} submitKey={slug} />
  </>;
}
