import { NextResponse } from 'next/server';
import { directoryEntries, normalizeDirectoryFilters } from '../../../listings';

// The JSON directory carries the same thresholded, filtered and paginated data
// as the HTML directory, through the same store functions and normalization.
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  // Repeated params keep the FIRST value, matching how the HTML page reads
  // them (normalizeDirectoryFilters takes arrays' first element).
  const raw: Record<string, string> = {};
  for (const [key, value] of params.entries())
    if (!(key in raw)) raw[key] = value;
  const { filters, page } = normalizeDirectoryFilters(raw);
  const { entries, pageSize, total } = await directoryEntries(filters, page);
  return NextResponse.json(
    { entries, page, pageSize, total },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
