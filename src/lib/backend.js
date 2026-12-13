// Client for the Fact Check Live server (Supabase): sign-in with an emailed
// code, the account (plan and minutes), billing, the fact-checking proxy and
// the admin numbers. No chrome.* here except chromeSessionStore, so the rest
// runs in Node tests with a mocked fetch.

export const SESSION_KEY = 'fclSession';

export class BackendError extends Error {
  constructor(message, { status = 0, kind = 'unknown', retryable = false, fatal = false, account = null } = {}) {
    super(message);
    this.name = 'BackendError';
    this.status = status;
    this.kind = kind; // auth, quota, limit, service, upstream, bad_output, payments, network, config, ...
    this.retryable = retryable;
    this.fatal = fatal; // the checking session should stop
    this.account = account;
  }
}

// The signed-in session lives in chrome.storage.local, shared by the side
// panel, the settings page and the admin page.
export function chromeSessionStore(key = SESSION_KEY) {
  return {
    get: async () => (await chrome.storage.local.get(key))[key] || null,
    set: async (value) => (value ? chrome.storage.local.set({ [key]: value }) : chrome.storage.local.remove(key)),
  };
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });

// Supabase Auth, PostgREST and our functions each word errors differently.
function errorText(data) {
  if (!data || typeof data !== 'object') return '';
  if (data.error && typeof data.error === 'object') return data.error.message || '';
  return data.msg || data.error_description || data.message || (typeof data.error === 'string' ? data.error : '');
}

function functionError(status, data) {
  const e = data?.error && typeof data.error === 'object' ? data.error : {};
  const message = e.message || errorText(data) || `Server error (${status}).`;
  const opts = { status, account: e.account || null };
  if (status === 401) return new BackendError('Your sign-in has expired. Sign in again from Settings.', { ...opts, kind: 'auth', fatal: true });
  if (status === 402) return new BackendError(message, { ...opts, kind: 'quota', fatal: true });
  if (status === 429) return e.code === 'limit' ? new BackendError(message, { ...opts, kind: 'limit' }) : new BackendError('The server is busy. Retrying shortly.', { ...opts, kind: 'rate', retryable: true });
  if (status === 503) return new BackendError(message, { ...opts, kind: 'service', fatal: true });
  if (e.code === 'bad_output') return new BackendError(message, { ...opts, kind: 'bad_output' });
  if (e.code === 'payments') return new BackendError(message, { ...opts, kind: 'payments' });
  if (status >= 500) return new BackendError(message, { ...opts, kind: 'upstream', retryable: true });
  return new BackendError(message, { ...opts, kind: e.code || 'bad_request' });
}

export function createBackend({ url, key, store, fetchImpl, now = () => Date.now(), backoffMs = 1000 }) {
  const base = String(url || '').replace(/\/+$/, '');
  const configured = !!(base && key);
  const doFetch = fetchImpl || globalThis.fetch.bind(globalThis);
  let refreshing = null;

  // One HTTP call. Network failures and timeouts become retryable errors;
  // a cancelled request (signal) is rethrown as is.
  async function raw(path, { method = 'POST', body, token, signal, timeoutMs = 30000 } = {}) {
    if (!configured) {
      throw new BackendError('This copy of the extension is not connected to a server yet. See "Set up the backend" in the README.', { kind: 'config', fatal: true });
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new DOMException('Timed out', 'TimeoutError')), timeoutMs);
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const headers = { apikey: key, 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await doFetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return { res, data };
    } catch (e) {
      if (signal?.aborted) throw e;
      const timedOut = e?.name === 'TimeoutError' || ctrl.signal.reason?.name === 'TimeoutError';
      throw new BackendError(timedOut ? 'The server took too long to answer.' : 'Could not reach the server. Check your connection.', { kind: 'network', retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function toSession(data) {
    const expiresAt = Number(data.expires_at) > 0 ? Number(data.expires_at) * 1000 : now() + (Number(data.expires_in) || 3600) * 1000;
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt,
      user: { id: data.user?.id || '', email: data.user?.email || '' },
    };
  }

  async function requestCode(email) {
    const address = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new BackendError('Enter a valid email address.', { kind: 'input' });
    const { res, data } = await raw('/auth/v1/otp', { body: { email: address, create_user: true } });
    if (res.status === 429) throw new BackendError('Too many codes requested. Wait a minute, then try again.', { status: 429, kind: 'rate' });
    if (!res.ok) throw new BackendError(errorText(data) || `Could not send the code (${res.status}).`, { status: res.status, kind: 'auth' });
  }

  async function verifyCode(email, code) {
    const token = String(code || '').replace(/\s+/g, '');
    if (!/^\d{6,10}$/.test(token)) throw new BackendError('Enter the code from the email.', { kind: 'input' });
    const { res, data } = await raw('/auth/v1/verify', { body: { type: 'email', email: String(email || '').trim(), token } });
    if (!res.ok || !data?.access_token) {
      const wrong = res.status === 400 || res.status === 401 || res.status === 403;
      throw new BackendError(wrong ? 'That code is wrong or has expired. Ask for a new one.' : errorText(data) || `Sign-in failed (${res.status}).`, { status: res.status, kind: 'auth' });
    }
    const session = toSession(data);
    await store.set(session);
    return session;
  }

  async function refresh(old) {
    const { res, data } = await raw('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: old.refreshToken } });
    if (res.ok && data?.access_token) {
      const next = toSession(data);
      await store.set(next);
      return next.accessToken;
    }
    if (res.status === 429 || res.status >= 500) throw new BackendError('Could not renew your sign-in. Retrying shortly.', { status: res.status, kind: 'network', retryable: true });
    // Another extension page may have renewed it a moment ago with the same token.
    const latest = await store.get();
    if (latest?.refreshToken && latest.refreshToken !== old.refreshToken && latest.expiresAt - now() > 60_000) return latest.accessToken;
    await store.set(null);
    return null;
  }

  // A valid access token, renewed when it has less than a minute left; null when signed out.
  async function accessToken() {
    const s = await store.get();
    if (!s?.accessToken) return null;
    if (s.expiresAt - now() > 60_000) return s.accessToken;
    if (!refreshing) refreshing = refresh(s).finally(() => (refreshing = null));
    return refreshing;
  }

  async function authed(path, opts = {}) {
    const token = await accessToken();
    if (!token) throw new BackendError('Sign in to check videos.', { status: 401, kind: 'auth', fatal: true });
    const out = await raw(path, { ...opts, token });
    if (out.res.status === 401) {
      await store.set(null);
      throw new BackendError('Your sign-in has expired. Sign in again from Settings.', { status: 401, kind: 'auth', fatal: true });
    }
    return out;
  }

  async function signOut() {
    const s = await store.get();
    await store.set(null);
    if (s?.accessToken) await raw('/auth/v1/logout', { token: s.accessToken }).catch(() => {});
  }

  async function rpc(fn, args, what) {
    const { res, data } = await authed(`/rest/v1/rpc/${fn}`, { body: args });
    if (!res.ok) {
      const forbidden = res.status === 403;
      throw new BackendError(errorText(data) || `Could not load ${what} (${res.status}).`, { status: res.status, kind: forbidden ? 'forbidden' : 'server', retryable: res.status >= 500 });
    }
    return data;
  }

  // POST to an Edge Function, retrying what is safe to retry.
  async function callFunction(name, body, { signal, retries = 2, timeoutMs = 150000 } = {}) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let out;
      try {
        out = await authed(`/functions/v1/${name}`, { body, signal, timeoutMs });
      } catch (e) {
        if (!(e instanceof BackendError) || !e.retryable || attempt === retries) throw e;
        lastErr = e;
        await sleep(backoffMs * 2 ** attempt, signal);
        continue;
      }
      if (out.res.ok) return out.data;
      lastErr = functionError(out.res.status, out.data);
      if (lastErr.retryable && attempt < retries) {
        await sleep(backoffMs * 1.5 * 2 ** attempt, signal);
        continue;
      }
      throw lastErr;
    }
    throw lastErr;
  }

  return {
    configured,
    requestCode,
    verifyCode,
    signOut,
    getSession: () => store.get(),
    accessToken,
    callFunction,
    account: () => rpc('my_account', {}, 'your account'),
    adminStats: (from, to) => rpc('admin_stats', { p_from: from, p_to: to }, 'the dashboard'),
    subscribe: (plan, currency = 'INR') => callFunction('billing', { action: 'subscribe', plan, currency }, { retries: 0, timeoutMs: 30000 }),
    cancelSubscription: () => callFunction('billing', { action: 'cancel' }, { retries: 0, timeoutMs: 30000 }),
  };
}
