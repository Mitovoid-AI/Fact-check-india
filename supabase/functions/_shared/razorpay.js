// Razorpay: create and cancel subscriptions, and check webhook signatures.
const API = 'https://api.razorpay.com/v1';

export class RazorpayError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'RazorpayError';
    this.status = status;
  }
}

export function createRazorpay({ keyId, keySecret, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch.bind(globalThis);
  const auth = `Basic ${btoa(`${keyId}:${keySecret}`)}`;

  async function call(method, path, body) {
    if (!keyId || !keySecret) throw new RazorpayError('RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set on the server.', 0);
    const res = await doFetch(`${API}${path}`, {
      method,
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new RazorpayError(data?.error?.description || `Razorpay returned ${res.status}`, res.status);
    return data;
  }

  return {
    // Monthly plan, charged automatically (UPI Autopay or card mandate).
    // short_url in the response is the page where the customer pays.
    createSubscription: ({ planId, totalCount, notes }) =>
      call('POST', '/subscriptions', { plan_id: planId, total_count: totalCount, quantity: 1, customer_notify: true, notes }),
    // atCycleEnd: keep the subscription until the paid month ends.
    cancelSubscription: (id, atCycleEnd) =>
      call('POST', `/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: !!atCycleEnd }),
  };
}

// X-Razorpay-Signature is the hex HMAC-SHA256 of the raw request body, keyed
// with the webhook secret. `rawBody` must be the exact bytes received.
export async function verifyWebhookSignature(rawBody, signature, secret) {
  if (!signature || !secret) return false;
  const enc = new TextEncoder();
  const bytes = typeof rawBody === 'string' ? enc.encode(rawBody) : rawBody;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
  const expected = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqual(expected, signature.trim().toLowerCase());
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
