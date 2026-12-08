// Small HTTP helpers shared by the Edge Functions. Standard Request/Response
// only, so the handlers run unchanged in Deno (deployed) and Node (tests).

// Every call needs the user's token, so any origin may call (the extension's
// origin is chrome-extension://<id>, which differs per install).
export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

export function errorResponse(e, log = console.error) {
  if (e instanceof HttpError) return json(e.status, { error: { code: e.code, message: e.message, ...e.extra } });
  log('Unhandled error:', e);
  return json(500, { error: { code: 'server', message: 'Something went wrong on the server. Try again.' } });
}

export async function readJson(req, maxBytes) {
  if (Number(req.headers.get('content-length')) > maxBytes) throw new HttpError(413, 'too_large', 'Request too large.');
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, 'too_large', 'Request too large.');
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'bad_request', 'The request body must be a JSON object.');
}

export function bearer(req) {
  const m = (req.headers.get('authorization') || '').match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : '';
}

export const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function clampInt(v, min, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}
