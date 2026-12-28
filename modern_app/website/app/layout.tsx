import Link from 'next/link';
import HistoryRefresh from './history-refresh';
import { ClerkProvider, SignOutButton } from '@clerk/nextjs';
import { Playfair_Display, Montserrat, Source_Code_Pro } from 'next/font/google';
import { resolveAppSession, appAuthStatus } from '../app-auth';
import { signOutAction } from '../actions';
import { clerkAllowedRedirectOrigins } from './origin';
import './style.css';
import './narrow.css';
import './story.css';
import './forms.css';

// RR-29: the three families of the warm editorial system, self-hosted by
// next/font — downloaded at build time and served from this origin, so no
// browser request ever goes to Google. Playfair Display carries the display
// headlines, Montserrat everything else, Source Code Pro the numeric readouts.
const display = Playfair_Display({ subsets: ['latin'], weight: ['600'], style: ['normal', 'italic'], variable: '--font-display', display: 'swap' });
const text = Montserrat({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-body', display: 'swap' });
const mono = Source_Code_Pro({ subsets: ['latin'], weight: ['500'], variable: '--font-mono', display: 'swap' });

export const metadata = { title: 'Recruiter Rankings · Synthetic Workflow Demo', robots: { index: false, follow: false } };

export default async function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  const user = await resolveAppSession();
  const auth = appAuthStatus();
  const clerk = auth.clerk && auth.publishableKey;
  // RR-10: both sign-in paths can be live at once, so the banner names each one.
  const paths = [clerk && 'Real Clerk sign-in', auth.demo && 'Fake sign-in'].filter(Boolean).join(' · ') || 'No sign-in configured';
  const body = <><HistoryRefresh/>
    <div className="notice">Synthetic workflow demo <span>Fictional data · {paths} · Nothing here is real</span></div>
    <header className="header">
      <Link href="/" className="brand"><span className="mark">R<span>R</span></span><span>recruiter<span className="brand-light">rankings</span></span></Link>
      <div className="auth-nav">
        {user ? <><div className="who"><span>{user.role === 'candidate' ? 'Reviewer' : user.role === 'moderator' ? 'Moderator' : 'Recruiter'}</span>{user.displayName}</div>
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
  return <html lang="en" className={`${display.variable} ${text.variable} ${mono.variable}`}><body>{clerk ? <ClerkProvider publishableKey={auth.publishableKey!} allowedRedirectOrigins={clerkAllowedRedirectOrigins()}>{body}</ClerkProvider> : body}</body></html>;
}
