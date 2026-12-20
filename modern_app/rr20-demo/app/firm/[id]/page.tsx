import { notFound } from 'next/navigation';
import { publicFirmProfile } from '../../../listings';
import { quarterlyTrend } from '../../../../rr8/trends';
import { resolveAppSession } from '../../../app-auth';
import ProfileView from '../../profile';
import { canonical } from '../../origin';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return { alternates: { canonical: canonical(`/firm/${encodeURIComponent(id)}`) } };
}

export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ submitted?: string; error?: string }> }) {
  const { id } = await params;
  const query = await searchParams;
  if (!/^[1-9]\d{0,14}$/.test(id) || !Number.isSafeInteger(Number(id))) notFound();
  const profile = await publicFirmProfile(Number(id));
  if (!profile) notFound();
  const trend = await quarterlyTrend('firm', Number(id));
  const user = await resolveAppSession();
  return <>
    {query.error && <div className="banner error">{query.error}</div>}
    {query.submitted === '1' && !query.error && <div className="banner success">Thanks — your review is pending moderation.</div>}
    <ProfileView profile={profile} trend={trend} kind="Firm" url={canonical(`/firm/${id}`)} user={user} submitKey={id} />
  </>;
}
