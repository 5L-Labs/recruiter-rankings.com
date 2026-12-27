import { initialsFor, lookFor } from '../avatar';

// RR-28: the illustrated avatar itself — inline SVG, no images. RR-29 settles the
// palette on the warm editorial tokens: recruiter avatars are round on the cream
// surface-variant with a small deterministic rim decoration and the person's
// initials; firm avatars are an institution mark on a rounded square of the high
// cream. Both render server-side and carry no text a screen reader needs (the
// adjacent heading already names the listing), so the glyphs are aria-hidden.

function RimDecoration({ variant, mark }: { variant: number; mark: string }) {
  const opacity = 0.6;
  switch (variant % 6) {
    case 0: return <g opacity={opacity} fill={mark}>
      <circle cx="14" cy="14" r="2.4"/><circle cx="20" cy="10" r="1.7"/>
    </g>;
    case 1: return <path d="M31 5 A19 19 0 0 1 43 17" fill="none" stroke={mark} strokeWidth="2.6" strokeLinecap="round" opacity={opacity}/>;
    case 2: return <g stroke={mark} strokeWidth="2.4" strokeLinecap="round" opacity={opacity}>
      <line x1="7" y1="36" x2="12" y2="41"/><line x1="12" y1="33" x2="17" y2="38"/>
    </g>;
    case 3: return <rect x="34" y="34" width="7" height="7" rx="1.5" transform="rotate(45 37.5 37.5)" fill="none" stroke={mark} strokeWidth="2.2" opacity={opacity}/>;
    case 4: return <path d="M4 17 A20 20 0 0 1 17 4 L17 8 A16 16 0 0 0 8 17 Z" fill={mark} opacity={opacity}/>;
    default: return <g opacity={opacity} fill={mark}>
      <circle cx="38" cy="12" r="2"/><circle cx="42" cy="18" r="1.6"/><circle cx="35" cy="18" r="1.6"/>
    </g>;
  }
}

export default function Avatar({ name, kind, large = false }: { name: string; kind: 'recruiter' | 'firm'; large?: boolean }) {
  const look = lookFor(name, kind);
  const common = { viewBox: '0 0 48 48', width: '100%', height: '100%', 'aria-hidden': true, focusable: false } as const;
  if (kind === 'firm')
    return <svg className={`avatar-illustration firm${large ? ' large' : ''}`} {...common}>
      <rect x="1" y="1" width="46" height="46" rx="12" fill={look.tint}/>
      {/* The simple firm mark: a roofline over columns — an institution, not a
          person. Full opacity: at card size a faint mark reads as a blank tile. */}
      <g stroke={look.mark} strokeWidth="3" strokeLinecap="round" fill="none">
        <path d="M12 17 L24 10 L36 17"/>
        <line x1="15" y1="21" x2="15" y2="33"/><line x1="24" y1="21" x2="24" y2="33"/><line x1="33" y1="21" x2="33" y2="33"/>
        <path d="M11 37 H37"/>
      </g>
    </svg>;
  return <svg className={`avatar-illustration${large ? ' large' : ''}`} {...common}>
    <circle cx="24" cy="24" r="23" fill={look.tint}/>
    <RimDecoration variant={look.variant} mark={look.mark}/>
    <text x="24" y="24" textAnchor="middle" dominantBaseline="central" fontSize="16" fontWeight="700"
      fill={look.fg} style={{ fontFamily: 'inherit', letterSpacing: '0.02em' }}>{initialsFor(name)}</text>
  </svg>;
}
