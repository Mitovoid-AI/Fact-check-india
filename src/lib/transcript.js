// Transcript handling: parse YouTube caption payloads into timed segments,
// cut segments into windows for claim extraction, and format them for prompts.
// A segment is { start: seconds, dur: seconds, text }.

export function parseJson3(json) {
  const events = Array.isArray(json?.events) ? json.events : [];
  const out = [];
  for (const ev of events) {
    if (!Array.isArray(ev.segs) || ev.tStartMs == null) continue;
    const text = ev.segs
      .map((s) => s.utf8 || '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    out.push({ start: ev.tStartMs / 1000, dur: (ev.dDurationMs || 0) / 1000, text });
  }
  out.sort((a, b) => a.start - b.start);
  return dropRepeats(out);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

// Fallback for the XML caption formats (srv1 <text start dur>, srv3 <p t d>).
export function parseTimedTextXml(xml) {
  const out = [];
  const srv1 = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  const srv3 = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  const attr = (attrs, name) => {
    const m = attrs.match(new RegExp(`\\b${name}="([^"]*)"`));
    return m ? parseFloat(m[1]) : NaN;
  };
  let m;
  while ((m = srv1.exec(xml))) {
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const start = attr(m[1], 'start');
    if (text && Number.isFinite(start)) out.push({ start, dur: attr(m[1], 'dur') || 0, text });
  }
  if (!out.length) {
    while ((m = srv3.exec(xml))) {
      const text = decodeEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      const t = attr(m[1], 't');
      if (text && Number.isFinite(t)) out.push({ start: t / 1000, dur: (attr(m[1], 'd') || 0) / 1000, text });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return dropRepeats(out);
}

// Some caption tracks repeat the same line back to back; keep one copy.
function dropRepeats(segs) {
  const out = [];
  for (const s of segs) {
    const prev = out[out.length - 1];
    if (prev && prev.text === s.text && s.start - prev.start < 10) {
      prev.dur = Math.max(prev.dur, s.start + s.dur - prev.start);
      continue;
    }
    out.push({ ...s });
  }
  return out;
}

export function segEnd(seg) {
  return seg.start + (seg.dur || 0);
}

// Cut the transcript into windows of roughly `target` seconds, preferring to end
// on a sentence boundary, never longer than `max` seconds.
export function buildWindows(segments, { target = 60, max = 90 } = {}) {
  const windows = [];
  let from = 0;
  for (let i = 0; i < segments.length; i++) {
    const span = segEnd(segments[i]) - segments[from].start;
    const isLast = i === segments.length - 1;
    const sentenceEnd = /[.!?।]["')\]]?$/.test(segments[i].text);
    if (isLast || span >= max || (span >= target && sentenceEnd)) {
      windows.push({
        id: windows.length,
        start: segments[from].start,
        end: segEnd(segments[i]),
        from,
        to: i,
      });
      from = i + 1;
    }
  }
  return windows;
}

export function formatClock(totalSeconds) {
  const t = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// "[m:ss] text" lines for segments from..to (inclusive).
export function formatLines(segments, from, to) {
  const lines = [];
  for (let i = Math.max(0, from); i <= to && i < segments.length; i++) {
    lines.push(`[${formatClock(segments[i].start)}] ${segments[i].text}`);
  }
  return lines.join('\n');
}

// Index of the first segment that starts within `seconds` before segment `from`.
export function contextStartIndex(segments, from, seconds = 30) {
  if (from <= 0 || from > segments.length) return from;
  const anchor = from < segments.length ? segments[from].start : segEnd(segments[from - 1]);
  const limit = anchor - seconds;
  let i = from;
  while (i > 0 && segments[i - 1].start >= limit) i--;
  return i;
}

// Parse "1:02:03", "12:34", "754" or 754 into seconds.
export function toSeconds(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  const v = value.trim().replace(/^\[|\]$/g, '');
  if (/^\d+(\.\d+)?$/.test(v)) return parseFloat(v);
  const parts = v.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

// True when a caption track is in `lang` ("hi" matches "hi" and "hi-IN").
// No language chosen means any track will do. YouTube sometimes labels its
// auto captions with the wrong language (a Hindi speech captioned as Bangla),
// so a video without captions in the chosen language is transcribed instead.
export function hasCaptionsIn(tracks, lang) {
  if (!lang) return true;
  const base = (code) => String(code || '').split('-')[0].toLowerCase();
  return (tracks || []).some((t) => base(t.languageCode) === base(lang));
}
