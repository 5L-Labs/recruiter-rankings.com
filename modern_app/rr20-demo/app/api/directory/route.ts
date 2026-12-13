import { NextResponse } from 'next/server';
import { directoryEntries } from '../../../listings';

// The JSON directory carries the same thresholded data as the HTML directory.
export async function GET(request: Request) {
  const q = new URL(request.url).searchParams.get('q') ?? '';
  const entries = await directoryEntries(q);
  return NextResponse.json({ entries }, { headers: { 'Cache-Control': 'no-store' } });
}
