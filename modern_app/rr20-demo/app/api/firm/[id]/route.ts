import { NextResponse } from 'next/server';
import { publicJson } from '../../../../listings';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[1-9]\d{0,14}$/.test(id) || !Number.isSafeInteger(Number(id)))
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const profile = await publicJson('firm', Number(id));
  if (!profile) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(profile, { headers: { 'Cache-Control': 'no-store' } });
}
