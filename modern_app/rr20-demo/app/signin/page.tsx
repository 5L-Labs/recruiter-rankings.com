import Link from 'next/link';
import { cookies } from 'next/headers';
import { SignIn } from '@clerk/nextjs';
import { authStatus, demoAccounts, SESSION_COOKIE, resolveSession } from '../../session';
import { appAuthStatus, resolveAppSession, clerkAuth } from '../../app-auth';
import { signInAction, registerClerkUserAction } from '../../actions';
import { canonical } from '../origin';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in · Synthetic Workflow Demo', alternates: { canonical: canonical('/signin') } };

// One page, one active sign-in mode. Demo mode keeps the fake walkthrough exactly as it
// was. Clerk mode renders the real Clerk widget and, once signed in, the only
// registration step RR-7 allows: pick reviewer or recruiter — LinkedIn is verified on the
// Clerk account server-side, and moderation is never reachable from this page.
export default async function SignInPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const query = await searchParams;
  const auth = appAuthStatus();

  if (auth.mode === 'off') return <main className="profile"><section className="summary methodology">
    <h1>Sign in</h1><p>Sign-in is not configured in this environment.</p></section></main>;

  if (auth.mode === 'clerk') {
    const current = await resolveAppSession();
    if (current) return <main className="profile"><section className="summary methodology">
      <h1>Sign in</h1><p>You are signed in as <b>{current.displayName}</b> ({current.role === 'candidate' ? 'reviewer' : current.role}). Head back to the <Link href="/">directory</Link>.</p></section></main>;
    const { userId } = await clerkAuth();
    return <main className="profile">
      <Link className="back" href="/">← &nbsp; Back to directory</Link>
      {query.error && <div className="banner error">{query.error}</div>}
      <div className="split">
        <section className="panel">
          {!userId ? <>
            <div className="eyebrow muted">REAL SIGN-IN · CLERK</div>
            <h2>Sign in with Clerk</h2>
            <p className="hint">Sessions are validated server-side. Both reviewer and recruiter accounts require a LinkedIn connection on the Clerk account; moderation is owner-only and lives with the one configured owner, never on this page.</p>
            <SignIn signUpUrl="/signin"/>
          </> : <>
            <div className="eyebrow muted">REGISTER · CLERK SESSION ACTIVE</div>
            <h2>Choose your role</h2>
            <p className="hint">Your Clerk account is verified against LinkedIn server-side. Pick the role you are here for; a recruiter listing still needs a moderator-approved ownership claim before it is marked verified.</p>
            <form action={registerClerkUserAction}>
              <div className="field">
                <label htmlFor="role">ROLE</label>
                <select id="role" name="role" defaultValue="reviewer">
                  <option value="reviewer">Reviewer (candidate)</option>
                  <option value="recruiter">Recruiter</option>
                </select>
              </div>
              <button className="button-primary" type="submit">Register and continue</button>
            </form>
          </>}
        </section>
        <div className="side">
          <section className="panel">
            <div className="eyebrow muted">OWNER-ONLY · MODERATION</div>
            <h2>Moderation</h2>
            <p className="hint">Moderation is not part of registration. The single configured owner Clerk account opens the dashboard at <Link href="/moderate">/moderate</Link> after signing in; everyone else is refused.</p>
          </section>
        </div>
      </div>
    </main>;
  }

  // Demo mode: fake sign-in for the synthetic walkthrough — sign up as a reviewer or
  // recruiter with any display name, or pick one of the pre-seeded accounts. This is
  // never authentication, and moderation is not reachable from here: the owner uses the
  // separate token panel below.
  const demoAuth = authStatus();
  if (!demoAuth.enabled) return <main className="profile"><section className="summary methodology">
    <h1>Sign in</h1><p>Sign-in is disabled in this environment.</p></section></main>;
  const current = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  if (current) return <main className="profile"><section className="summary methodology">
    <h1>Sign in</h1><p>You are signed in as <b>{current.displayName}</b> ({current.role}). Head back to the <Link href="/">directory</Link>.</p></section></main>;
  const accounts = await demoAccounts();
  return <main className="profile">
    <Link className="back" href="/">← &nbsp; Back to directory</Link>
    {query.error && <div className="banner error">{query.error}</div>}
    <div className="split">
      <section className="panel">
        <div className="eyebrow muted">FAKE SIGN-IN · DEMO ONLY</div>
        <h2>Create a demo account</h2>
        <p className="hint">Pick a display name and a role. Sign-up offers reviewer or recruiter; moderation is owner-only and not part of this form. Nothing here is verified — this exists only to walk through the synthetic workflow.</p>
        <form action={signInAction}>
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
      </section>
      <div className="side">
        <section className="panel">
          <div className="eyebrow muted">OR PICK AN EXISTING ACCOUNT</div>
          <h2>Seeded accounts</h2>
          <p className="hint">Synthetic users converted from the legacy fictional dataset — reviewers and recruiters only. Anyone can play these roles; it is a demo.</p>
          {accounts.length === 0 && <p className="empty">No seeded accounts.</p>}
          {accounts.map(account => <form key={account.userId} action={signInAction} style={{ marginBottom: 8 }}>
            <input type="hidden" name="existingUserId" value={account.userId}/>
            <button className="button-ghost" type="submit">{account.displayName} · {account.role}</button>
          </form>)}
        </section>
        <section className="panel">
          <div className="eyebrow muted">OWNER-ONLY · MODERATION</div>
          <h2>Owner sign-in</h2>
          <p className="hint">The demo owner moderates with a token, not an account picker. It resolves server-side to the one protected moderator identity.</p>
          <form action={signInAction}>
            <div className="field">
              <label htmlFor="ownerToken">MODERATION TOKEN</label>
              <input id="ownerToken" name="ownerToken" type="password" autoComplete="off" placeholder="From the demo owner's environment"/>
            </div>
            <button className="button-primary" type="submit">Sign in as owner</button>
          </form>
        </section>
      </div>
    </div>
    </main>;
    }
