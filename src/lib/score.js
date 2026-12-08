import { VERDICTS } from './verdict.js';

// Video-level tally over finished checks. Repeated claims count once.
// "Held up" = true + mostly true. The percentage is taken over claims that
// could be checked; "can't verify" results are reported separately.
export function scoreClaims(claims) {
  const counts = Object.fromEntries(VERDICTS.map((v) => [v, 0]));
  for (const c of claims) {
    if (c.status !== 'done' || c.dupOf || !c.result) continue;
    counts[c.result.verdict] = (counts[c.result.verdict] || 0) + 1;
  }
  const checkable = counts.true + counts.mostly_true + counts.misleading + counts.false;
  const heldUp = counts.true + counts.mostly_true;
  return {
    counts,
    checkable,
    heldUp,
    unverifiable: counts.unverifiable,
    total: checkable + counts.unverifiable,
    pct: checkable ? Math.round((heldUp / checkable) * 100) : null,
  };
}
