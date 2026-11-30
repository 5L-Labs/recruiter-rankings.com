// Explicit configuration avoids trusting an arbitrary Host header for canonical URLs.
export const origin = (process.env.RR20_PREVIEW_ORIGIN ?? 'http://localhost:3000').replace(/\/$/, '');
export const canonical = (path: string) => `${origin}${path}`;
