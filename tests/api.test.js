import test from 'node:test';
import assert from 'node:assert/strict';
import { request, classifyError, chat, OpenRouterError } from '../src/lib/openrouter.js';
import { createApi } from '../src/lib/factcheck.js';

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
  };
}

function mockFetch(handlers) {
  const calls = [];
  const fn = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, init, body });
    const h = handlers[Math.min(calls.length - 1, handlers.length - 1)];
    return typeof h === 'function' ? h(url, body) : h;
  };
  fn.calls = calls;
  return fn;
}

const SETTINGS = {
  apiKey: 'sk-or-test',
  extractModel: 'test/extract',
  verifyModel: 'test/verify',
  sttModel: 'test/stt',
  explainLanguage: 'English',
  audioLanguage: 'hi',
  maxSearches: 3,
};

test('classifyError maps status codes to actionable kinds', () => {
  assert.equal(classifyError(401, {}).kind, 'auth');
  assert.equal(classifyError(401, {}).fatal, true);
  assert.equal(classifyError(402, {}).kind, 'credits');
  assert.equal(classifyError(429, {}).retryable, true);
  assert.equal(classifyError(503, {}).retryable, true);
  assert.equal(classifyError(400, { error: { message: 'foo/bar is not a valid model ID' } }).kind, 'model');
  assert.equal(classifyError(404, { error: { message: 'No endpoints found that support tool use' } }).fatal, true);
  assert.equal(classifyError(400, { error: { message: 'bad schema' } }).kind, 'bad_request');
});

test('request refuses to run without a key', async () => {
  await assert.rejects(request('/x', { apiKey: '' }), (e) => e instanceof OpenRouterError && e.kind === 'auth');
});

test('request retries a rate limit and then succeeds', async () => {
  const f = mockFetch([jsonResponse(429, { error: { code: 429, message: 'slow down' } }), jsonResponse(200, { ok: 1 })]);
  const data = await request('/chat/completions', { apiKey: 'k', body: {}, fetchImpl: f, backoffMs: 1 });
  assert.deepEqual(data, { ok: 1 });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer k');
});

test('request does not retry a bad key', async () => {
  const f = mockFetch([jsonResponse(401, { error: { code: 401, message: 'No auth credentials found' } })]);
  await assert.rejects(request('/chat/completions', { apiKey: 'k', body: {}, fetchImpl: f, backoffMs: 1 }), (e) => e.kind === 'auth');
  assert.equal(f.calls.length, 1);
});

test('request treats an error inside a 200 body as an error', async () => {
  const f = mockFetch([jsonResponse(200, { error: { code: 402, message: 'Insufficient credits' } })]);
  await assert.rejects(request('/chat/completions', { apiKey: 'k', body: {}, fetchImpl: f, backoffMs: 1 }), (e) => e.kind === 'credits');
});

test('chat returns content, annotations and cost', async () => {
  const f = mockFetch([
    jsonResponse(200, {
      model: 'm',
      choices: [{ finish_reason: 'stop', message: { content: [{ type: 'text', text: 'hi' }], annotations: [{ type: 'url_citation', url_citation: { url: 'https://a.example' } }] } }],
      usage: { cost: 0.0123 },
    }),
  ]);
  const r = await chat({ apiKey: 'k', model: 'm', messages: [], fetchImpl: f });
  assert.equal(r.content, 'hi');
  assert.equal(r.annotations.length, 1);
  assert.equal(r.cost, 0.0123);
});

test('extractClaims asks for a JSON schema and falls back without it on a 400', async () => {
  const claims = { claims: [{ t: 5, quote: 'q', claim: 'Exports doubled between 2014 and 2024.', speaker: null, topic: 'trade', checkability: 5 }] };
  const f = mockFetch([
    jsonResponse(400, { error: { code: 400, message: 'Invalid schema for response_format' } }),
    jsonResponse(200, { choices: [{ message: { content: '```json\n' + JSON.stringify(claims) + '\n```' } }], usage: { cost: 0.001 } }),
  ]);
  const api = createApi({ getSettings: () => SETTINGS, fetchImpl: f });
  const r = await api.extractClaims({ video: { title: 'Speech', publishDate: '2026-02-24' }, contextLines: '', newLines: '[0:05] exports doubled', maxClaims: 5 });
  assert.deepEqual(r.claims, claims);
  assert.equal(r.cost, 0.001);
  assert.equal(f.calls[0].body.model, 'test/extract');
  assert.equal(f.calls[0].body.response_format.type, 'json_schema');
  assert.equal(f.calls[1].body.response_format, undefined);
  assert.match(f.calls[0].body.messages[1].content, /NEW TRANSCRIPT:\n\[0:05\] exports doubled/);
  assert.match(f.calls[0].body.messages[1].content, /PUBLISHED: 2026-02-24/);
});

test('verifyClaim sends the web search tool and grounds sources in annotations', async () => {
  const answer = {
    verdict: 'misleading',
    confidence: 'medium',
    summary: 'Exports rose 60%, not 100%.',
    explanation: 'Trade data shows a 60% rise [1].',
    correct_figure: 'about 60%',
    sources: [{ n: 1, url: 'https://commerce.gov.example/trade', title: 'Trade data', publisher: 'Commerce' }],
  };
  const f = mockFetch([
    jsonResponse(200, {
      choices: [{ message: { content: JSON.stringify(answer), annotations: [{ type: 'url_citation', url_citation: { url: 'https://commerce.gov.example/trade', title: 'Trade data' } }] } }],
      usage: { cost: 0.02 },
    }),
  ]);
  const api = createApi({ getSettings: () => SETTINGS, fetchImpl: f });
  const r = await api.verifyClaim({ claim: { claim: 'Exports doubled between 2014 and 2024.', quote: 'exports doubled', speaker: 'Minister X' }, video: { title: 'Speech', channel: 'News', publishDate: '2026-02-24' } });
  assert.equal(r.result.verdict, 'misleading');
  assert.equal(r.result.sources.length, 1);
  assert.equal(r.cost, 0.02);
  const body = f.calls[0].body;
  assert.equal(body.model, 'test/verify');
  assert.deepEqual(body.tools, [{ type: 'openrouter:web_search', parameters: { max_results: 5, max_uses: 3 } }]);
  assert.match(body.messages[1].content, /^Claim: Exports doubled/);
  assert.match(body.messages[1].content, /Said by Minister X/);
  assert.match(body.messages[0].content, /said \(2026-02-24\)/);
});

test('verifyClaim retries once on unparseable output, then fails with the cost attached', async () => {
  const bad = jsonResponse(200, { choices: [{ message: { content: 'I could not decide.' } }], usage: { cost: 0.01 } });
  const f = mockFetch([bad, bad]);
  const api = createApi({ getSettings: () => SETTINGS, fetchImpl: f });
  await assert.rejects(api.verifyClaim({ claim: { claim: 'x is y in 2020' }, video: {} }), (e) => e.kind === 'bad_output' && Math.abs(e.cost - 0.02) < 1e-9);
  assert.equal(f.calls.length, 2);
});

test('transcribe posts base64 audio to the speech-to-text endpoint', async () => {
  const f = mockFetch([jsonResponse(200, { text: 'namaste', usage: { cost: 0.0009 } })]);
  const api = createApi({ getSettings: () => SETTINGS, fetchImpl: f });
  const r = await api.transcribe({ base64: 'AAAA', format: 'webm' });
  assert.equal(r.text, 'namaste');
  assert.match(f.calls[0].url, /\/audio\/transcriptions$/);
  assert.deepEqual(f.calls[0].body, { model: 'test/stt', input_audio: { data: 'AAAA', format: 'webm' }, language: 'hi' });
});
