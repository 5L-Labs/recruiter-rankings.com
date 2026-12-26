// A UserError is a validation or policy denial whose message is written for the
// visitor: it is safe to show as a form banner (see bannerMessage in
// website/actions.ts). Anything else that escapes a store or form call is
// unexpected — the action layer logs it server-side and shows a generic
// banner instead, so internals (a misconfigured env var, a database error, a
// provider outage) never reach a redirect URL. Operator-facing refusals stay
// plain Errors on purpose: their message belongs in the server log, not in a
// banner.
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}
