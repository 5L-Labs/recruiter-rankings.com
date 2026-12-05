import type { MetadataRoute } from 'next';
import { sitemapEntries } from '../listings';
import { canonical } from './origin';

export const dynamic = 'force-dynamic';
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const entries = await sitemapEntries();
  return ['/', '/methodology', ...entries.map(entry => `/${entry.kind}/${encodeURIComponent(entry.key)}`)].map(path => ({ url: canonical(path) }));
}
