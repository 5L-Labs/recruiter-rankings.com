import Link from 'next/link';
import HistoryRefresh from './history-refresh';
import { cookies } from 'next/headers';
import { SESSION_COOKIE, resolveSession, authStatus } from '../session';
import { signOutAction } from '../actions';
import './style.css';
import './narrow.css';
import './story.css';
import './forms.css';

export const metadata = { title: 'Recruiter Rankings · Synthetic Workflow Demo', robots: { index: false, follow: false } };

export default async function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  const user = await resolveSession((await cookies()).get(SESSION_COOKIE)?.value);
  const auth = authStatus();
  return <html lang="en"><body><HistoryRefresh/>
    <div className="notice">SYNTHETIC WORKFLOW DEMO <span>Fictional data · Fake sign-in · Nothing here is real</span></div>
    <header className="header">
      <Link href="/" className="brand"><span className="mark">R<span>R</span></span><span>recruiter<span className="brand-light">rankings</span></span></Link>
      <span className="header-tag">CANDIDATE-FIRST RECRUITING</span>
      <div className="auth-nav">
        {user ? <>
          <div className="who"><span>{user.role === 'candidate' ? 'REVIEWER' : user.role.toUpperCase()}</span>{user.displayName}</div>
          {user.role === 'recruiter' && <Link href="/register/recruiter">Register a listing</Link>}
          {user.role === 'moderator' && <Link href="/moderate">Moderation</Link>}
          <form action={signOutAction}><button className="button-ghost" type="submit">Sign out</button></form>
        </> : auth.enabled && <Link href="/signin">Sign in</Link>}
      </div>
    </header>
    {children}
    <footer><span>Recruiter Rankings <b>·</b> 5L Labs LLC</span><Link href="/methodology">Methodology</Link><span>Fictional demo · Fake sign-in</span></footer>
  </body></html>;
}
