// RR-23 hosted preview: the demo personas are the only sign-in on a hosted preview, so
// they need an explicit opt-in that the demo setting alone can never provide. The switch
// is its own variable, default off, and it only opens the demo path in production when
// the deployment also declares its public origin (RR20_PREVIEW_ORIGIN) — a preview
// is exactly what that origin names. Unknown values fail loudly at startup
// (instrumentation.ts); here they read as off.
export const PREVIEW_DEMO_AUTH_ENV = 'RR20_PREVIEW_DEMO_AUTH';
export const PREVIEW_ORIGIN_ENV = 'RR20_PREVIEW_ORIGIN';

export function previewDemoAuthEnabled(): boolean {
  return process.env[PREVIEW_DEMO_AUTH_ENV] === 'enabled' && !!process.env[PREVIEW_ORIGIN_ENV];
}
