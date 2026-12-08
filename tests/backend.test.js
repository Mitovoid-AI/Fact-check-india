// Extension-side client: sign-in, token renewal, error mapping, and the
// session's API calls going through the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackend, BackendError } from '../src/lib/backend.js';
import { createApi } from '../src/lib/factcheck.js';

const URL_ = 'https://proj.supabase.co';
const KEY = 'sb_publishable_test';

function memoryStore(initial = null) {
  let value = initial;
  return { get: async () => value, set: async (v) => (value = v), peek: () => value };
}

function respond(status, body) {
  return new Response(body === undefined ? '' : JSON.stringify(body), { status });
}

function mockFetch(route) {
  const calls = [];
  const fn = async (url, init) => {
    const path = url.replace(URL_, '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, headers: init.headers, body });
    return route(path, body, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const T0 = 1_800_000_000_000;
const session = (over = {}) => ({ accessToken: 'at1', refreshToken: 'rt1', expiresAt: T0 + 3600_000, user: { id: 'u1', email: 'a@example.com' }, ...over });

test('sign-in: request a code, verify it, store the session', async () => {
  const store = memoryStore();
  const f = mockFetch((path) => {
    if (path === '/auth/v1/otp') return respond(200, {});
    if (path === '/auth/v1/verify') return respond(200, { access_token: 'at1', refresh_token: 'rt1', expires_in: 3600, user: { id: 'u1', email: 'a@example.com' } });
    return respond(404, {});
  });
  const b = createBackend({ url: URL_ + '/', key: KEY, store, fetchImpl: f, now: () => T0 });
  await assert.rejects(b.requestCode('not-an-email'), /valid email/);
  await b.requestCode(' a@example.com ');
  assert.deepEqual(f.calls[0].body, { email: 'a@example.com', create_user: true });
  assert.equal(f.calls[0].headers.apikey, KEY);
  assert.equal(f.calls[0].headers.Authorization, undefined);
  await assert.rejects(b.verifyCode('a@example.com', '12'), /code from the email/);
  const s = await b.verifyCode('a@example.com', '123 456');
  assert.deepEqual(f.calls[1].body, { type: 'email', email: 'a@example.com', token: '123456' });
  assert.equal(s.expiresAt, T0 + 3600_000);
  assert.deepEqual(store.peek().user, { id: 'u1', email: 'a@example.com' });
});

test('sign-in: wrong code and rate limits get plain messages', async () => {
  const f = mockFetch((path) => (path === '/auth/v1/otp' ? respond(429, { msg: 'rate' }) : respond(403, { code: 403, error_code: 'otp_expired', msg: 'Token has expired or is invalid' })));
  const b = createBackend({ url: URL_, key: KEY, store: memoryStore(), fetchImpl: f });
  await assert.rejects(b.requestCode('a@example.com'), /Wait a minute/);
  await assert.rejects(b.verifyCode('a@example.com', '123456'), /wrong or has expired/);
});

test('an unconfigured build says so instead of calling anything', async () => {
  const b = createBackend({ url: '', key: '', store: memoryStore(session()), fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.equal(b.configured, false);
  await assert.rejects(b.requestCode('a@example.com'), (e) => e.kind === 'config' && /not connected to a server/.test(e.message));
});

test('tokens renew shortly before expiry, once even when asked twice', async () => {
  const store = memoryStore(session({ expiresAt: T0 + 30_000 }));
  const f = mockFetch((path) => {
    if (path.startsWith('/auth/v1/token')) return respond(200, { access_token: 'at2', refresh_token: 'rt2', expires_at: T0 / 1000 + 3600, user: { id: 'u1' } });
    return respond(200, { ok: true });
  });
  const b = createBackend({ url: URL_, key: KEY, store, fetchImpl: f, now: () => T0 });
  const [x, y] = await Promise.all([b.accessToken(), b.accessToken()]);
  assert.deepEqual([x, y], ['at2', 'at2']);
  assert.equal(f.calls.filter((c) => c.path.startsWith('/auth/v1/token')).length, 1);
  assert.deepEqual(f.calls[0].body, { refresh_token: 'rt1' });
  assert.equal(store.peek().refreshToken, 'rt2');
  await b.account();
  assert.equal(f.calls.at(-1).headers.Authorization, 'Bearer at2');
  assert.equal(f.calls.at(-1).path, '/rest/v1/rpc/my_account');
});

test('a refused refresh signs the user out; a 401 from the server does too', async () => {
  let store = memoryStore(session({ expiresAt: T0 }));
  let b = createBackend({ url: URL_, key: KEY, store, fetchImpl: mockFetch(() => respond(400, { error: 'invalid_grant' })), now: () => T0 });
  assert.equal(await b.accessToken(), null);
  assert.equal(store.peek(), null);
  await assert.rejects(b.callFunction('factcheck', {}), (e) => e.kind === 'auth' && e.fatal);

  store = memoryStore(session());
  b = createBackend({ url: URL_, key: KEY, store, fetchImpl: mockFetch(() => respond(401, { msg: 'JWT expired' })), now: () => T0 });
  await assert.rejects(b.account(), (e) => e.kind === 'auth');
  assert.equal(store.peek(), null);
});

test('function errors: quota and service stop the session, busy and network are retried, limits are not', async () => {
  const account = { seconds_used: 900, seconds_limit: 900 };
  const cases = [
    [402, { error: { code: 'quota', message: "You've used all 15 minutes", account } }, { kind: 'quota', fatal: true, retryable: false }],
    [503, { error: { code: 'service', message: 'unavailable' } }, { kind: 'service', fatal: true, retryable: false }],
    [429, { error: { code: 'limit', message: 'Too many' } }, { kind: 'limit', fatal: false, retryable: false }],
    [502, { error: { code: 'bad_output', message: 'no JSON' } }, { kind: 'bad_output', fatal: false, retryable: false }],
  ];
  for (const [status, body, want] of cases) {
    const b = createBackend({ url: URL_, key: KEY, store: memoryStore(session()), fetchImpl: mockFetch(() => respond(status, body)), now: () => T0, backoffMs: 1 });
    const err = await b.callFunction('factcheck', {}).catch((e) => e);
    assert.ok(err instanceof BackendError, `status ${status}`);
    assert.deepEqual({ kind: err.kind, fatal: err.fatal, retryable: err.retryable }, want, `status ${status}`);
  }

  // 502 upstream, then a network failure, then success: retried twice.
  let n = 0;
  const f = async () => {
    n++;
    if (n === 1) return respond(502, { error: { code: 'upstream', message: 'x' } });
    if (n === 2) throw new TypeError('fetch failed');
    return respond(200, { text: 'ok' });
  };
  const b = createBackend({ url: URL_, key: KEY, store: memoryStore(session()), fetchImpl: f, now: () => T0, backoffMs: 1 });
  assert.deepEqual(await b.callFunction('factcheck', {}), { text: 'ok' });
  assert.equal(n, 3);
});

test('the session API sends tasks to the factcheck function and reports the account', async () => {
  const seen = [];
  const accounts = [];
  const f = mockFetch((path, body) => {
    seen.push({ path, body });
    const account = { seconds_used: 120, seconds_limit: 900 };
    if (body.task === 'extract') return respond(200, { claims: { claims: [] }, account });
    if (body.task === 'verify') return respond(200, { result: { verdict: 'true' }, account });
    if (body.task === 'transcribe') return respond(402, { error: { code: 'quota', message: 'used up', account: { ...account, seconds_used: 900 } } });
    return respond(400, {});
  });
  const backend = createBackend({ url: URL_, key: KEY, store: memoryStore(session()), fetchImpl: f, now: () => T0 });
  const api = createApi({ backend, getSettings: () => ({ explainLanguage: 'Hindi', audioLanguage: 'hi' }), onAccount: (a) => accounts.push(a.seconds_used) });

  await api.extractClaims({ video: { title: 'T' }, contextLines: '', newLines: '[0:01] x', seconds: 60 });
  const r = await api.verifyClaim({ claim: { claim: 'c', quote: 'q', speaker: null, t: 5, id: 'c1' }, video: { title: 'T' } });
  assert.equal(r.result.verdict, 'true');
  await assert.rejects(api.transcribe({ base64: 'AAAA', format: 'webm', seconds: 15 }), (e) => e.kind === 'quota' && e.fatal);

  assert.ok(seen.every((s) => s.path === '/functions/v1/factcheck'));
  assert.deepEqual(seen[0].body, { task: 'extract', video: { title: 'T' }, contextLines: '', newLines: '[0:01] x', seconds: 60 });
  assert.deepEqual(seen[1].body.claim, { claim: 'c', quote: 'q', speaker: null });
  assert.equal(seen[1].body.language, 'Hindi');
  assert.deepEqual(seen[2].body, { task: 'transcribe', base64: 'AAAA', format: 'webm', seconds: 15, language: 'hi' });
  assert.deepEqual(accounts, [120, 120, 900]);
});
