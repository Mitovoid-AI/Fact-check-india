// Grounds the checking model's answer in its web search results.
// Moved here from src/lib/verdict.js: it runs on the server, before the
// result reaches the extension.
export const VERDICTS = ['true', 'mostly_true', 'misleading', 'false', 'unverifiable'];
export const CONFIDENCE = ['high', 'medium', 'low'];

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Compare URLs loosely: ignore scheme, www, trailing slash, hash and tracking params.
export function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref$|ref_src)/i.test(k)) u.searchParams.delete(k);
    }
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    const path = u.pathname.replace(/\/+$/, '');
    const q = u.searchParams.toString();
    return `${host}${path}${q ? `?${q}` : ''}`;
  } catch {
    return String(url || '').trim().toLowerCase();
  }
}

function publisherFromUrl(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isHttpUrl(url) {
  return /^https?:\/\//i.test(url);
}

// Turn the verification model's JSON plus the search annotations into a result
// the UI can trust:
// - unknown verdict/confidence values fall back to the cautious option;
// - when search annotations exist, only sources that appear in them are kept
//   (a URL the model wrote but search never returned may be invented);
// - a verdict other than "unverifiable" with no sources left is downgraded.
export function normalizeVerdict(raw, annotations = []) {
  const notes = [];
  let verdict = str(raw?.verdict).toLowerCase().replace(/[\s-]+/g, '_');
  if (verdict === 'mostly_false') verdict = 'misleading';
  if (verdict === 'unverified' || verdict === 'cannot_verify') verdict = 'unverifiable';
  if (!VERDICTS.includes(verdict)) verdict = 'unverifiable';

  let confidence = str(raw?.confidence).toLowerCase();
  if (!CONFIDENCE.includes(confidence)) confidence = 'low';

  const found = new Map();
  for (const a of annotations || []) {
    const c = a?.url_citation || a;
    if (c?.url && isHttpUrl(c.url)) found.set(normalizeUrl(c.url), { url: c.url, title: str(c.title) });
  }

  const modelSources = (Array.isArray(raw?.sources) ? raw.sources : [])
    .filter((s) => s && isHttpUrl(str(s.url)))
    .map((s, i) => ({
      n: Number.isFinite(Number(s.n)) ? Number(s.n) : i + 1,
      url: str(s.url),
      title: str(s.title),
      publisher: str(s.publisher) || publisherFromUrl(s.url),
    }));

  let sources;
  let unconfirmed = false;
  if (found.size) {
    sources = modelSources.filter((s) => found.has(normalizeUrl(s.url)));
    const dropped = modelSources.length - sources.length;
    if (dropped > 0) notes.push(`${dropped} cited link${dropped > 1 ? 's were' : ' was'} not in the search results and ${dropped > 1 ? 'were' : 'was'} removed.`);
    if (!sources.length) {
      sources = [...found.values()].slice(0, 5).map((f, i) => ({
        n: i + 1,
        url: f.url,
        title: f.title,
        publisher: publisherFromUrl(f.url),
      }));
    }
  } else {
    sources = modelSources;
    unconfirmed = sources.length > 0;
  }
  sources = sources.slice(0, 6).map((s) => ({ ...s, title: s.title || s.publisher }));

  if (verdict !== 'unverifiable' && sources.length === 0) {
    notes.push('No sources were returned, so the verdict was changed to "Can\'t verify".');
    verdict = 'unverifiable';
    confidence = 'low';
  }

  const correction = str(raw?.correct_figure ?? raw?.correction);
  return {
    verdict,
    confidence,
    summary: str(raw?.summary).slice(0, 300),
    explanation: str(raw?.explanation).slice(0, 1500),
    correction: /^(null|none|n\/a)$/i.test(correction) ? '' : correction.slice(0, 300),
    sources,
    unconfirmedSources: unconfirmed,
    notes,
  };
}
