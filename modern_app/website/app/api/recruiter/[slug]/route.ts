import { NextResponse } from 'next/server';
import { publicJson } from '../../../../listings';

// Public JSON mirrors the HTML profile exactly: identity always, aggregates only past the
// five-distinct-approved threshold. Same store function, same rule.
export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const profile = await publicJson('recruiter', slug);
  if (!profile) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(profile, { headers: { 'Cache-Control': 'no-store' } });
}
