import Link from 'next/link';
import { SignIn } from '@clerk/nextjs';
import { demoAccounts } from '../../session';
import { appAuthStatus, resolveAppSession, clerkAuth } from '../../app-auth';
import { signInAction, registerClerkUserAction } from '../../actions';
import { canonical, safeNextPath } from '../origin';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in · Synthetic Workflow Demo', alternates: { canonical: canonical('/signin') } };

// One page, both sign-in paths side by side (RR-10): the fake demo walkthrough —
// fixture personas, sign-up and the owner token — and, when the Clerk keys are
// configured, the real Clerk widget with the one registration step RR-7 allows
// (reviewer or recruiter; LinkedIn is verified on the Clerk account server-side).
// Moderation is never reachable from this page. A ?next= target is honored after any
// successful sign-in or registration, validated to same-site paths only.
export default async function SignInPage({ searchParams }: { searchParams: Promise<{ error?: string; next?: string }> }) {
  const query = await searchParams;
  const auth = appAuthStatus();
  if (!auth.signInAvailable) return <main className="profile"><section className="summary methodology">
    <h1>Sign in</h1><p>Sign-in is not configured in this environment.</p></section></main>;
  const next = safeNextPath(query.next);

  const current = await resolveAppSession();
  if (current) return <main className="profile"><section className="summary methodology">
    <h1>Sign in</h1>
    <p>You are signed in as <b>{current.displayName}</b> ({current.role === 'candidate' ? 'reviewer' : current.role}).{' '}
      {next ? <>Head on to <Link href={next}>where you were going</Link>.</> : <>Head back to the <Link href="/">directory</Link>.</>}</p>
  </section></main>;

  // The demo path: fake sign-in for the synthetic walkthrough. Never authentication,
  // and rendered only while the demo switch is on (in production that means only on a
  // hosted preview behind RR20_PREVIEW_DEMO_AUTH).
  const demoSignUpPanel = !auth.demo ? null : <section className="panel">
    <div className="eyebrow muted">FAKE SIGN-IN · DEMO ONLY</div>
    <h2>Create a demo account</h2>
    <p className="hint">Pick a display name and a role. Sign-up offers reviewer or recruiter; moderation is owner-only and not part of this form. Nothing here is verified — this exists only to walk through the synthetic workflow.</p>
    <form action={signInAction}>
      <input type="hidden" name="next" value={next}/>
      <div className="field">
        <label htmlFor="displayName">DISPLAY NAME</label>
        <input id="displayName" name="displayName" required maxLength={60} placeholder="e.g. Jordan Reviewer"/>
      </div>
      <div className="field">
        <label htmlFor="role">ROLE</label>
        <select id="role" name="role" defaultValue="reviewer">
          <option value="reviewer">Reviewer (candidate)</option>
          <option value="recruiter">Recruiter</option>
        </select>
      </div>
      <button className="button-primary" type="submit">Create account and sign in</button>
    </form>
  </section>;

  // Real sign-in: the Clerk widget, or the role pick once a Clerk session is active.
  const clerkUserId = auth.clerk ? (await clerkAuth()).userId : null;
  const clerkPanel = !auth.clerk ? null : <section className="panel">
    {!clerkUserId ? <>
      <div className="eyebrow muted">REAL SIGN-IN · CLERK</div>
      <h2>Sign in with LinkedIn (Clerk)</h2>
      <p className="hint">Sessions are validated server-side. Both reviewer and recruiter accounts require a LinkedIn connection on the Clerk account; moderation is owner-only and lives with the one configured owner, never on this page.</p>
      <SignIn signUpUrl="/signin" fallbackRedirectUrl={next || '/'}/>
    </> : <>
      <div className="eyebrow muted">REGISTER · CLERK SESSION ACTIVE</div>
      <h2>Choose your role</h2>
      <p className="hint">Your Clerk account is verified against LinkedIn server-side. Pick the role you are here for; a recruiter listing still needs a moderator-approved ownership claim before it is marked verified.</p>
      <form action={registerClerkUserAction}>
        <input type="hidden" name="next" value={next}/>
        <div className="field">
          <label htmlFor="clerkRole">ROLE</label>
          <select id="clerkRole" name="role" defaultValue="reviewer">
            <option value="reviewer">Reviewer (candidate)</option>
            <option value="recruiter">Recruiter</option>
          </select>
        </div>
        <button className="button-primary" type="submit">Register and continue</button>
      </form>
    </>}
  </section>;

  // The fixed fixture personas (RR-10 item 1): only rows the provisioner or reseed
  // script marked as fixture. Accounts created through the sign-up form above are
  // never offered to other visitors.
  const accounts = auth.demo ? await demoAccounts() : [];
  const personasPanel = !auth.demo ? null : <section className="panel">
    <div className="eyebrow muted">OR PICK A SEEDED FIXTURE · DEMO ONLY</div>
    <h2>Fixture personas</h2>
    <p className="hint">Synthetic fixture personas converted from the legacy fictional dataset — reviewers and recruiters only. Anyone can play these roles; it is a demo. The set is fixed: sign-up accounts are never listed, and the reseed script (seed/preview-reseed.mjs) rebuilds exactly this fixture.</p>
    {accounts.length === 0 && <p className="empty">No fixture personas.</p>}
    {accounts.map(account => <form key={account.userId} action={signInAction} style={{ marginBottom: 8 }}>
      <input type="hidden" name="existingUserId" value={account.userId}/>
      <input type="hidden" name="next" value={next}/>
      <button className="button-ghost" type="submit">{account.displayName} · {account.role}</button>
    </form>)}
  </section>;

  const ownerTokenPanel = !auth.demo ? null : <section className="panel">
    <div className="eyebrow muted">OWNER-ONLY · MODERATION</div>
    <h2>Owner sign-in</h2>
    <p className="hint">The demo owner moderates with a token, not an account picker. It resolves server-side to the one protected moderator identity.</p>
    <form action={signInAction}>
      <input type="hidden" name="next" value={next}/>
      <div className="field">
        <label htmlFor="ownerToken">MODERATION TOKEN</label>
        <input id="ownerToken" name="ownerToken" type="password" autoComplete="off" placeholder="From the demo owner's environment"/>
      </div>
      <button className="button-primary" type="submit">Sign in as owner</button>
    </form>
  </section>;

  const moderationNote = !auth.clerk ? null : <section className="panel">
    <div className="eyebrow muted">OWNER-ONLY · MODERATION</div>
    <h2>Moderation</h2>
    <p className="hint">Moderation is not part of registration. The single configured owner Clerk account opens the dashboard at <Link href="/moderate">/moderate</Link> after signing in{auth.demo ? '; the demo owner can also sign in with the moderation token' : ''}; everyone else is refused.</p>
  </section>;

  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {query.error && <div className="banner error">{query.error}</div>}
    <div className="split">
      <div className="side">{demoSignUpPanel}{clerkPanel}</div>
      <div className="side">{personasPanel}{ownerTokenPanel}{moderationNote}</div>
    </div>
  </main>;
}
