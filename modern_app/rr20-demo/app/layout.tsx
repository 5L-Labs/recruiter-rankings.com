import Link from 'next/link';
import HistoryRefresh from './history-refresh';
import { ClerkProvider, SignOutButton } from '@clerk/nextjs';
import { resolveAppSession, appAuthStatus } from '../app-auth';
import { signOutAction } from '../actions';
import './style.css';
import './narrow.css';
import './story.css';
import './forms.css';

export const metadata = { title: 'Recruiter Rankings · Synthetic Workflow Demo', robots: { index: false, follow: false } };

export default async function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  const user = await resolveAppSession();
  const auth = appAuthStatus();
  const clerk = auth.clerk && auth.publishableKey;
  // RR-10: both sign-in paths can be live at once, so the banner names each one.
  const paths = [clerk && 'Real Clerk sign-in', auth.demo && 'Fake sign-in'].filter(Boolean).join(' · ') || 'No sign-in configured';
  const body = <><HistoryRefresh/>
    <div className="notice">SYNTHETIC WORKFLOW DEMO <span>Fictional data · {paths} · Nothing here is real</span></div>
    <header className="header">
      <Link href="/" className="brand"><span className="mark">R<span>R</span></span><span>recruiter<span className="brand-light">rankings</span></span></Link>
      <span className="header-tag">CANDIDATE-FIRST RECRUITING</span>
      <div className="auth-nav">
        {user ? <><div className="who"><span>{user.role === 'candidate' ? 'REVIEWER' : user.role.toUpperCase()}</span>{user.displayName}</div>
          {user.role === 'recruiter' && <Link href="/register/recruiter">Register a listing</Link>}
          {user.role === 'moderator' && <Link href="/moderate">Moderation</Link>}
          {user.clerkUserId
            // A Clerk-signed-in user clears the Clerk session (and its cookie) through
            // this button; a demo user gets the demo-cookie form action below.
            ? <SignOutButton redirectUrl="/"><button className="button-ghost" type="button">Sign out</button></SignOutButton>
            : <form action={signOutAction}><button className="button-ghost" type="submit">Sign out</button></form>}
        </> : auth.signInAvailable && <Link href="/signin">Sign in</Link>}
      </div>
    </header>
    {children}
    <footer><span>Recruiter Rankings <b>·</b> 5L Labs LLC</span><Link href="/methodology">Methodology</Link><Link href="/feedback">Feedback</Link><span>Fictional demo · {paths}</span></footer>
  </>;
  // ClerkProvider mounts only when real sign-in is configured; the demo mode and the
  // unconfigured state render exactly as before.
  return <html lang="en"><body>{clerk ? <ClerkProvider publishableKey={auth.publishableKey!}>{body}</ClerkProvider> : body}</body></html>;
}
