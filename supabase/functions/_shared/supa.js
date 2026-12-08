// The Edge Functions' way into the project's own Supabase APIs, using the
// secret key: check a user's access token, and call the SQL functions from
// supabase/migrations. Plain fetch, no SDK, so it is testable in Node.

// New-style keys (sb_secret_...) go only in the apikey header; legacy
// service_role keys are JWTs and also go in Authorization.
const isJwt = (key) => key.split('.').length === 3;

export function createSupa({ url, serviceKey, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch.bind(globalThis);
  const base = String(url || '').replace(/\/+$/, '');
  const keyHeaders = () => (isJwt(serviceKey) ? { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` } : { apikey: serviceKey });

  // Returns { id, email } for a valid access token, null otherwise.
  async function getUser(token) {
    if (!token) return null;
    const res = await doFetch(`${base}/auth/v1/user`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${token}` },
    });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) throw new Error(`Supabase auth returned ${res.status}`);
    const user = await res.json();
    return user?.id ? { id: user.id, email: user.email || '' } : null;
  }

  async function rpc(fn, args) {
    const res = await doFetch(`${base}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { ...keyHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Database function ${fn} returned ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  return { getUser, rpc };
}
