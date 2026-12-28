import { notFound } from 'next/navigation';
import { publicFirmProfile, rosterContext } from '../../../listings';
import { quarterlyTrend } from '../../../../reviews/trends';
import { resolveAppSession } from '../../../app-auth';
import ProfileView from '../../profile';
import { canonical } from '../../origin';
import { bannerText } from '../../../banners';

export const dynamic = 'force-dynamic';
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return { alternates: { canonical: canonical(`/firm/${encodeURIComponent(id)}`) } };
}

export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ submitted?: string; error?: string }> }) {
  const { id } = await params;
  const query = await searchParams;
  if (!/^[1-9]\d{0,14}$/.test(id) || !Number.isSafeInteger(Number(id))) notFound();
  // The firm profile, its trend, the session and the roster are independent reads;
  // fetch them in one round instead of four in sequence.
  const [profile, trend, user, context] = await Promise.all([
    publicFirmProfile(Number(id)),
    quarterlyTrend('firm', Number(id)),
    resolveAppSession(),
    // RR-30 Profile Context: the firm's listed roster, each recruiter linked with
    // its own published score.
    rosterContext(Number(id)),
  ]);
  if (!profile) notFound();
  return <>
    {bannerText(query.error) && <div className="banner error">{bannerText(query.error)}</div>}
    {query.submitted === '1' && !query.error && <div className="banner success">Thanks — your review is pending moderation.</div>}
    <ProfileView profile={profile} trend={trend} kind="Firm" url={canonical(`/firm/${id}`)} user={user} submitKey={id} context={context} />
  </>;
}
