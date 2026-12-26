// RR-23: whether the global anonymous intake ceiling applies is a setting, not a
// code change: the owner keeps the ceiling until go-live (it bounds intake while
// the per-sender buckets are still demo-direct-mode forgery-soft) and flips to
// per-sender-only at launch. 'pre-launch' (the default, also when unset or empty)
// enforces both caps; 'launch' drops only the global ceiling — the per-sender
// bucket limit stands, and signed-in users were never subject to the ceiling.
// Anything else fails loudly: at startup (instrumentation.ts) and, as inner
// defense, in submitIntake (intake.ts), where the action layer maps the error to
// the same generic banner as every other deployment misconfiguration.
//
// This module deliberately imports nothing: instrumentation.ts reads these names
// to validate the setting at boot, and Next compiles instrumentation.ts for the
// Edge runtime as well (proxy.ts runs there), where 'node:crypto' via peer.ts and
// 'pg' via the database pool cannot load. Keeping the setting Node-free lets the
// boot check run in every runtime; intakeLimitMode() itself reads process.env,
// which Next provides in both.

export const INTAKE_LIMIT_MODES = ['pre-launch', 'launch'] as const;
export type IntakeLimitMode = (typeof INTAKE_LIMIT_MODES)[number];
export const INTAKE_LIMIT_MODE_ENV = 'RR20_INTAKE_LIMIT_MODE';

export class InvalidIntakeLimitModeError extends Error {
  constructor() {
    super(`${INTAKE_LIMIT_MODE_ENV} must be 'pre-launch' or 'launch' (or unset)`);
    this.name = 'InvalidIntakeLimitModeError';
  }
}

export function intakeLimitMode(): IntakeLimitMode {
  const value = process.env[INTAKE_LIMIT_MODE_ENV];
  if (value === undefined || value === '') return 'pre-launch';
  if ((INTAKE_LIMIT_MODES as readonly string[]).includes(value)) return value as IntakeLimitMode;
  throw new InvalidIntakeLimitModeError();
}
