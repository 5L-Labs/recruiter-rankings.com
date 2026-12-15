import type { MetadataRoute } from 'next';
import { canonical } from './origin';

export const dynamic = 'force-dynamic';

// Public surfaces crawlers may index: the directory, profiles and the methodology.
const ALLOW = ['/', '/recruiter', '/firm', '/methodology'];
// Everything else is private: moderation, the JSON APIs, sign-in and account
// routes, and the private feedback/takedown intake (RR-9). Nothing here lists a
// URL that is not already reachable from the public footer or sign-in page.
const DISALLOW = ['/moderate', '/api', '/signin', '/register', '/submit', '/feedback'];

export default function robots(): MetadataRoute.Robots {
  // The sitemap URL comes from the configured origin, never a hard-coded host.
  return {
    rules: [{ userAgent: '*', allow: ALLOW, disallow: DISALLOW }],
    sitemap: canonical('/sitemap.xml'),
  };
}
