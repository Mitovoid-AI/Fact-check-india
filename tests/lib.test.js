import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJson3, parseTimedTextXml, buildWindows, formatClock, formatLines, toSeconds, contextStartIndex, hasCaptionsIn } from '../src/lib/transcript.js';
import { parseJsonLoose } from '../supabase/functions/_shared/json.js';
import { normalizeClaims, findDuplicate, similarity } from '../src/lib/claims.js';
import { normalizeVerdict, normalizeUrl } from '../supabase/functions/_shared/grounding.js';
import { scoreClaims } from '../src/lib/score.js';

test('parseJson3 keeps text events and drops newline-only appends', () => {
  const json = {
    events: [
      { tStartMs: 0, dDurationMs: 4000, id: 1, wpWinPosId: 1 },
      { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: 'unemployment is' }, { utf8: ' at 3.5%', tOffsetMs: 600 }] },
      { tStartMs: 3900, dDurationMs: 50, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: 'the lowest in 50 years' }] },
    ],
  };
  const segs = parseJson3(json);
  assert.equal(segs.length, 2);
  assert.deepEqual(segs[0], { start: 1, dur: 3, text: 'unemployment is at 3.5%' });
  assert.equal(segs[1].start, 4);
});

test('parseJson3 tolerates missing events', () => {
  assert.deepEqual(parseJson3({}), []);
  assert.deepEqual(parseJson3(null), []);
});

test('parseTimedTextXml reads srv1 and srv3 and decodes entities', () => {
  const srv1 = '<transcript><text start="1.5" dur="2">Tom &amp; Jerry &#39;s</text><text start="4" dur="1">next</text></transcript>';
  assert.deepEqual(parseTimedTextXml(srv1)[0], { start: 1.5, dur: 2, text: "Tom & Jerry 's" });
  const srv3 = '<timedtext><body><p t="2000" d="1500">hello <s>world</s></p></body></timedtext>';
  assert.deepEqual(parseTimedTextXml(srv3), [{ start: 2, dur: 1.5, text: 'hello world' }]);
});

test('buildWindows cuts near the target length at sentence ends', () => {
  const segs = [];
  for (let i = 0; i < 40; i++) segs.push({ start: i * 5, dur: 5, text: i % 6 === 5 ? 'end of sentence.' : 'words' });
  const wins = buildWindows(segs, { target: 60, max: 90 });
  assert.ok(wins.length >= 2);
  for (const w of wins) assert.ok(w.end - w.start <= 90 + 5);
  assert.equal(wins[0].from, 0);
  assert.equal(wins[wins.length - 1].to, segs.length - 1);
  for (let i = 1; i < wins.length; i++) assert.equal(wins[i].from, wins[i - 1].to + 1);
});

test('formatClock and toSeconds round-trip', () => {
  assert.equal(formatClock(754), '12:34');
  assert.equal(formatClock(3723), '1:02:03');
  assert.equal(toSeconds('12:34'), 754);
  assert.equal(toSeconds('[1:02:03]'), 3723);
  assert.equal(toSeconds('754'), 754);
  assert.equal(toSeconds(12.5), 12.5);
  assert.ok(Number.isNaN(toSeconds('abc')));
});

test('formatLines and contextStartIndex', () => {
  const segs = [0, 10, 20, 30, 40, 50].map((s) => ({ start: s, dur: 10, text: `t${s}` }));
  assert.equal(formatLines(segs, 1, 2), '[0:10] t10\n[0:20] t20');
  assert.equal(contextStartIndex(segs, 4, 25), 2);
  assert.equal(contextStartIndex(segs, 0, 25), 0);
  assert.equal(contextStartIndex(segs, 6, 25), 4);
});

test('hasCaptionsIn matches the base language and treats no choice as a match', () => {
  // A Hindi speech that YouTube auto-captioned as Bangla: no Hindi captions.
  assert.equal(hasCaptionsIn([{ languageCode: 'bn', kind: 'asr' }], 'hi'), false);
  assert.equal(hasCaptionsIn([{ languageCode: 'hi-IN', kind: '' }], 'hi'), true);
  assert.equal(hasCaptionsIn([{ languageCode: 'en', kind: 'asr' }, { languageCode: 'hi', kind: '' }], 'hi'), true);
  assert.equal(hasCaptionsIn([{ languageCode: 'EN-us', kind: '' }], 'en'), true);
  assert.equal(hasCaptionsIn([{ languageCode: 'bn', kind: 'asr' }], ''), true);
  assert.equal(hasCaptionsIn([], 'hi'), false);
  assert.equal(hasCaptionsIn(undefined, 'hi'), false);
});

test('parseJsonLoose handles fences, prose and braces inside strings', () => {
  assert.deepEqual(parseJsonLoose('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonLoose('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseJsonLoose('Here you go: {"a":"x } y","b":[1,{"c":2}]} done'), { a: 'x } y', b: [1, { c: 2 }] });
  assert.throws(() => parseJsonLoose('no json here'));
  assert.throws(() => parseJsonLoose('{"a": 1'));
});

test('normalizeClaims filters weak claims and clamps times into the window', () => {
  const win = { start: 60, end: 120 };
  const raw = {
    claims: [
      { t: '1:30', quote: 'q', claim: 'Unemployment fell to 3.5 percent in 2025.', speaker: 'unknown', topic: 'jobs', checkability: 5 },
      { t: 500, quote: 'q', claim: 'Inflation is the lowest it has been in decades.', speaker: 'Jane Doe', topic: 'economy', checkability: 4 },
      { t: 70, quote: 'q', claim: 'We are great.', checkability: 1 },
      { t: 70, quote: 'q', claim: 'short' },
      null,
    ],
  };
  const out = normalizeClaims(raw, win);
  assert.equal(out.length, 2);
  assert.equal(out[0].t, 90);
  assert.equal(out[0].speaker, null);
  assert.equal(out[1].t, 120);
  assert.equal(out[1].speaker, 'Jane Doe');
});

test('findDuplicate matches rewordings but never claims with different numbers', () => {
  const existing = [{ id: 'c1', claim: 'Unemployment fell to 3.5 percent in 2025.' }];
  assert.equal(findDuplicate(existing, { claim: 'In 2025 unemployment fell to 3.5 percent.' })?.id, 'c1');
  assert.equal(findDuplicate(existing, { claim: 'Unemployment fell to 4.5 percent in 2025.' }), null);
  assert.equal(findDuplicate(existing, { claim: 'The army has 1.4 million soldiers.' }), null);
  assert.ok(similarity('a b c', 'x y z') === 0);
});

test('normalizeVerdict keeps only sources that search returned', () => {
  const raw = {
    verdict: 'False',
    confidence: 'high',
    summary: 'Official data shows 4.1%.',
    explanation: 'BLS reports 4.1% [1]. Invented [2].',
    correct_figure: '4.1%',
    sources: [
      { n: 1, url: 'https://www.bls.gov/news.release/empsit.nr0.htm?utm_source=x', title: 'Employment Situation', publisher: 'BLS' },
      { n: 2, url: 'https://made-up.example/page', title: 'Fake' },
    ],
  };
  const annotations = [{ type: 'url_citation', url_citation: { url: 'https://bls.gov/news.release/empsit.nr0.htm/', title: 'Employment Situation Summary' } }];
  const r = normalizeVerdict(raw, annotations);
  assert.equal(r.verdict, 'false');
  assert.equal(r.confidence, 'high');
  assert.equal(r.sources.length, 1);
  assert.equal(r.sources[0].n, 1);
  assert.equal(r.correction, '4.1%');
  assert.equal(r.unconfirmedSources, false);
  assert.match(r.notes.join(' '), /not in the search results/);
});

test('normalizeVerdict falls back to annotations, and downgrades verdicts without sources', () => {
  const ann = [{ type: 'url_citation', url_citation: { url: 'https://data.worldbank.org/x', title: 'World Bank' } }];
  const r1 = normalizeVerdict({ verdict: 'true', confidence: 'medium', sources: [] }, ann);
  assert.equal(r1.verdict, 'true');
  assert.equal(r1.sources[0].url, 'https://data.worldbank.org/x');

  const r2 = normalizeVerdict({ verdict: 'false', confidence: 'high', sources: [] }, []);
  assert.equal(r2.verdict, 'unverifiable');
  assert.equal(r2.confidence, 'low');

  const r3 = normalizeVerdict({ verdict: 'pants on fire', confidence: 'very', sources: [{ url: 'https://a.example/b' }] }, []);
  assert.equal(r3.verdict, 'unverifiable');
  assert.equal(r3.confidence, 'low');
  assert.equal(r3.unconfirmedSources, true);

  assert.equal(normalizeVerdict({ verdict: 'mostly-true', sources: [{ url: 'https://a.example/' }] }).verdict, 'mostly_true');
  assert.equal(normalizeVerdict({ verdict: 'true', correct_figure: 'null', sources: [{ url: 'https://a.example/' }] }).correction, '');
});

test('normalizeUrl ignores www, trailing slash, hash and tracking params', () => {
  assert.equal(normalizeUrl('https://www.Example.com/a/?utm_source=x#top'), 'example.com/a');
  assert.equal(normalizeUrl('http://example.com/a?id=2'), 'example.com/a?id=2');
});

test('scoreClaims counts finished, non-repeated claims', () => {
  const mk = (verdict, extra = {}) => ({ status: 'done', result: { verdict }, ...extra });
  const s = scoreClaims([
    mk('true'),
    mk('mostly_true'),
    mk('false'),
    mk('misleading'),
    mk('unverifiable'),
    mk('true', { dupOf: 'c1' }),
    { status: 'checking' },
  ]);
  assert.equal(s.checkable, 4);
  assert.equal(s.heldUp, 2);
  assert.equal(s.pct, 50);
  assert.equal(s.unverifiable, 1);
  assert.equal(s.total, 5);
  assert.equal(scoreClaims([]).pct, null);
});
