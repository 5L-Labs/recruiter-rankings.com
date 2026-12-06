import Link from 'next/link';
import { cookies } from 'next/headers';
import { authStatus, demoAccounts, SESSION_COOKIE, resolveSession } from '../../session';
import { signInAction } from '../../actions';
import { canonical } from '../origin';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Sign in · Synthetic Workflow Demo', alternates: { canonical: canonical('/signin') } };

// Fake sign-in for the synthetic walkthrough: sign up as a reviewer or recruiter with any
// display name, or pick one of the pre-seeded accounts. This is never authentication, and
// moderation is not reachable from here: the owner uses the separate token panel below.
export default async function SignIn({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const query = await searchParams;
  const auth = authStatus();
  if (!auth.enabled) return <main className="profile"><section className="summary methodology">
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
          <button type="submit">Create account and sign in</button>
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
            <button type="submit">Sign in as owner</button>
          </form>
        </section>
      </div>
    </div>
  </main>;
}
