import { NextResponse } from 'next/server';
import { directoryEntries, normalizeDirectoryFilters } from '../../../listings';

// The JSON directory carries the same thresholded, filtered and paginated data
// as the HTML directory, through the same store functions and normalization.
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const { filters, page } = normalizeDirectoryFilters(Object.fromEntries(params.entries()));
  const { entries, pageSize, total } = await directoryEntries(filters, page);
  return NextResponse.json(
    { entries, page, pageSize, total },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
