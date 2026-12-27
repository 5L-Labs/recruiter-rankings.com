// RR-29: the warm score anchor — a terracotta star beside a published score,
// on the directory card foot and the profile's overall line. Decorative by
// design: the number and its "out of 5" copy carry the meaning, so the glyph
// stays aria-hidden.
export default function Star({ size = 16 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="star-icon">
    <path fill="var(--terra, #A23E18)" d="M12 2.6l2.9 5.9 6.5 1-4.7 4.6 1.1 6.5L12 17.6l-5.8 3 1.1-6.5-4.7-4.6 6.5-1z"/>
  </svg>;
}
