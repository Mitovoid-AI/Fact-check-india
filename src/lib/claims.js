import { toSeconds } from './transcript.js';

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Validate the extraction model's output for one window.
export function normalizeClaims(raw, win, { minCheckability = 3, max = 5 } = {}) {
  const list = Array.isArray(raw?.claims) ? raw.claims : Array.isArray(raw) ? raw : [];
  const out = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const claim = str(c.claim).slice(0, 500);
    if (claim.length < 12) continue;
    const checkability = Math.round(Number(c.checkability));
    if (Number.isFinite(checkability) && checkability < minCheckability) continue;
    let t = toSeconds(c.t);
    if (!Number.isFinite(t)) t = win.start;
    t = Math.min(Math.max(t, win.start), win.end);
    let speaker = str(c.speaker);
    if (/^(null|none|unknown|n\/a|speaker)$/i.test(speaker)) speaker = '';
    out.push({
      t,
      quote: str(c.quote).slice(0, 400),
      claim,
      speaker: speaker || null,
      topic: str(c.topic).slice(0, 40),
      checkability: Number.isFinite(checkability) ? checkability : null,
    });
  }
  return out.slice(0, max);
}

const STOP = new Set(
  'a an the and or but of to in on at for from by with as is are was were be been being has have had do does did that this these those it its their there they he she we you i our his her them than then so such not no very more most also just about into over under after before up down out per'.split(' ')
);

function tokens(text) {
  return String(text)
    .toLowerCase()
    .replace(/(\d),(\d)/g, '$1$2')
    .split(/[^\p{L}\p{N}.%]+/u)
    .map((w) => w.replace(/^\.+|\.+$/g, ''))
    .filter((w) => w && !STOP.has(w));
}

function numbersIn(text) {
  return new Set(tokens(text).filter((w) => /\d/.test(w)));
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

export function similarity(a, b) {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

// A claim repeated later in the same video is checked once. Claims with
// different numbers are never treated as the same claim.
export function findDuplicate(existing, claim, threshold = 0.6) {
  const nums = numbersIn(claim.claim);
  for (const e of existing) {
    if (!sameSet(nums, numbersIn(e.claim))) continue;
    if (similarity(e.claim, claim.claim) >= threshold) return e;
  }
  return null;
}
