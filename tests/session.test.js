import test from 'node:test';
import assert from 'node:assert/strict';
import { FactCheckSession } from '../src/lib/session.js';
import { BackendError } from '../src/lib/backend.js';

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(session, rounds = 50) {
  for (let i = 0; i < rounds; i++) {
    await tick();
    if (!session.busy) {
      await tick();
      if (!session.busy) return;
    }
  }
}

// 6 minutes of transcript, one segment every 10 s, sentences end every 60 s.
function transcript(minutes = 6) {
  const segs = [];
  for (let s = 0; s < minutes * 60; s += 10) segs.push({ start: s, dur: 10, text: s % 60 === 50 ? `Line at ${s}.` : `line at ${s}` });
  return segs;
}

function mockApi({ claimsFor = () => [], verdict = 'true', failVerify } = {}) {
  const calls = { extract: [], verify: [], transcribe: [], transcribeSeconds: [] };
  return {
    calls,
    async extractClaims(input) {
      calls.extract.push(input);
      const first = input.newLines.match(/^\[(\d+):(\d\d)\]/m);
      const start = first ? Number(first[1]) * 60 + Number(first[2]) : 0;
      return { claims: { claims: claimsFor(start) }, cost: 0.001 };
    },
    async verifyClaim({ claim }) {
      calls.verify.push(claim);
      if (failVerify) throw failVerify;
      return { result: { verdict, confidence: 'high', summary: 's', explanation: 'e', correction: '', sources: [{ n: 1, url: 'https://a.example' }], notes: [] }, cost: 0.02 };
    },
    async transcribe({ base64, seconds }) {
      calls.transcribeSeconds.push(seconds);
      calls.transcribe.push(base64);
      return { text: `speech ${base64}`, cost: 0.0005 };
    },
  };
}

const claimAt = (t, text) => ({ t, quote: 'q', claim: text, speaker: null, topic: 'x', checkability: 5 });

test('captions mode checks only the windows near the playhead', async () => {
  const api = mockApi({ claimsFor: (start) => [claimAt(start + 5, `The deficit was ${start} billion dollars last year.`)] });
  const s = new FactCheckSession({ api, video: { title: 'T' }, mode: 'captions' });
  s.loadSegments(transcript(6));
  assert.ok(s.windows.length >= 5);
  s.start();
  s.setPlayhead(0, false);
  await settle(s);
  const done = s.windows.filter((w) => w.status === 'done');
  // Playhead 0 + 90 s lookahead: windows starting at 0 and 60 qualify, not later ones.
  assert.deepEqual(done.map((w) => w.start), [0, 60]);
  // Each window tells the server how many seconds of video it covers.
  assert.deepEqual(api.calls.extract.map((c) => c.seconds), [60, 60]);
  assert.equal(s.claims.length, 2);
  assert.ok(s.claims.every((c) => c.status === 'done'));
  assert.ok(Math.abs(s.cost - (0.002 + 0.04)) < 1e-9);

  // Verdicts for claims ahead of the playhead stay hidden.
  assert.equal(s.visibleClaims().length, 0);
  s.setPlayhead(10, false);
  assert.equal(s.visibleClaims().length, 1);
  assert.equal(s.pendingAhead(), 1);

  // Seeking forward checks the windows around the new position.
  s.setPlayhead(200, false);
  await settle(s);
  assert.ok(s.windows.find((w) => w.start === 180).status === 'done');
  s.stop();
});

test('a repeated claim is checked once', async () => {
  const api = mockApi({ claimsFor: () => [claimAt(0, 'Inflation fell to 2 percent in 2025.')] });
  const s = new FactCheckSession({ api, video: {}, mode: 'captions' });
  s.loadSegments(transcript(3));
  s.start();
  s.setPlayhead(0, false);
  await settle(s);
  assert.equal(api.calls.verify.length, 1);
  const dup = s.claims.find((c) => c.dupOf);
  assert.ok(dup);
  assert.equal(dup.status, 'duplicate');
  assert.equal(s.claimResult(dup).result.verdict, 'true');
});

test('a fatal error (bad key) stops the session with a clear message', async () => {
  const api = mockApi({
    claimsFor: (start) => [claimAt(start, `GDP grew ${start} percent.`)],
    failVerify: new BackendError('OpenRouter rejected the API key. Check it in Settings.', { kind: 'auth', fatal: true }),
  });
  const s = new FactCheckSession({ api, video: {}, mode: 'captions' });
  s.loadSegments(transcript(2));
  s.start();
  s.setPlayhead(0, false);
  await settle(s);
  assert.equal(s.status, 'error');
  assert.match(s.error, /API key/);
  assert.equal(s.errorKind, 'auth');
  assert.ok(!s.running);
});

test('after a fatal error, restarting retries the failed work', async () => {
  let keyOk = false;
  const api = mockApi({ claimsFor: (start) => [claimAt(start, `Wages rose ${start} percent.`)] });
  const extract = api.extractClaims;
  api.extractClaims = async (input) => {
    if (!keyOk) throw new BackendError('OpenRouter rejected the API key.', { kind: 'auth', fatal: true });
    return extract(input);
  };
  const s = new FactCheckSession({ api, video: {}, mode: 'captions' });
  s.loadSegments(transcript(1));
  s.start();
  s.setPlayhead(0, false);
  await settle(s);
  assert.equal(s.status, 'error');
  keyOk = true;
  s.start();
  await settle(s);
  assert.equal(s.status, 'running');
  assert.equal(s.windows[0].status, 'done');
  assert.equal(s.claims.length, 1);
  assert.equal(s.claims[0].status, 'done');
});

test('non-fatal failures mark the claim and can be retried', async () => {
  let fail = true;
  const api = mockApi({ claimsFor: (start) => (start === 0 ? [claimAt(3, 'Crime dropped 20 percent since 2020.')] : []) });
  const verify = api.verifyClaim;
  api.verifyClaim = async (input) => {
    if (fail) throw new BackendError('provider hiccup', { kind: 'server', retryable: true });
    return verify(input);
  };
  const s = new FactCheckSession({ api, video: {}, mode: 'captions' });
  s.loadSegments(transcript(1));
  s.start();
  s.setPlayhead(0, false);
  await settle(s);
  const c = s.claims[0];
  assert.equal(c.status, 'error');
  assert.equal(s.status, 'running');
  fail = false;
  s.retryClaim(c.id);
  await settle(s);
  assert.equal(c.status, 'done');
});

test('audio mode transcribes chunks in order and cuts windows of ~28 s', async () => {
  const api = mockApi({ claimsFor: (start) => [claimAt(start, `Speaker said ${start} schools were built.`)] });
  const s = new FactCheckSession({ api, video: {}, mode: 'audio' });
  s.start();
  s.setPlayhead(0, false);
  await Promise.all([
    s.addAudioChunk({ base64: 'A', format: 'webm', start: 0, end: 15 }),
    s.addAudioChunk({ base64: 'B', format: 'webm', start: 15, end: 30 }),
  ]);
  await settle(s);
  assert.deepEqual(api.calls.transcribe, ['A', 'B']);
  assert.deepEqual(api.calls.transcribeSeconds, [15, 15]);
  assert.equal(s.segments.length, 2);
  assert.equal(s.windows.length, 1);
  assert.equal(s.windows[0].status, 'done');
  assert.equal(s.claims.length, 1);
  assert.equal(s.visibleClaims().length, 1);

  // A short tail is checked when the video pauses.
  await s.addAudioChunk({ base64: 'C', format: 'webm', start: 30, end: 40 });
  assert.equal(s.windows.length, 1);
  s.setPlayhead(40, true);
  await settle(s);
  assert.equal(s.windows.length, 2);
});

test('audio mode: when the recording ends (a Short looped), the tail is checked without a pause', async () => {
  const api = mockApi({ claimsFor: (start) => [claimAt(start, `Speaker said ${start} schools were built.`)] });
  const s = new FactCheckSession({ api, video: {}, mode: 'audio' });
  s.start();
  s.setPlayhead(0, false);
  s.addAudioChunk({ base64: 'A', format: 'webm', start: 0, end: 15 });
  s.addAudioChunk({ base64: 'B', format: 'webm', start: 15, end: 22 });
  await s.endAudio();
  await settle(s);
  assert.deepEqual(api.calls.transcribe, ['A', 'B']);
  assert.equal(s.windows.length, 1);
  assert.equal(s.windows[0].end, 22);
  assert.equal(s.windows[0].status, 'done');

  // A chunk that arrives after the end is checked at once too.
  await s.addAudioChunk({ base64: 'C', format: 'webm', start: 22, end: 30 });
  await settle(s);
  assert.equal(s.windows.length, 2);

  // Starting again records normally: short chunks wait for a full window.
  s.stop();
  s.start();
  s.setPlayhead(30, false);
  await s.addAudioChunk({ base64: 'D', format: 'webm', start: 30, end: 40 });
  await settle(s);
  assert.equal(s.windows.length, 2);
});

test('stop and restart resumes interrupted work', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const api = mockApi({ claimsFor: (start) => [claimAt(start, `Taxes rose ${start} percent.`)] });
  const extract = api.extractClaims;
  api.extractClaims = async (input) => {
    await gate;
    if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return extract(input);
  };
  const s = new FactCheckSession({ api, video: {}, mode: 'captions' });
  s.loadSegments(transcript(1));
  s.start();
  s.setPlayhead(0, false);
  await tick();
  assert.equal(s.windows[0].status, 'extracting');
  s.stop();
  release();
  await settle(s);
  assert.equal(s.windows[0].status, 'pending');
  s.start();
  await settle(s);
  assert.equal(s.windows[0].status, 'done');
});
