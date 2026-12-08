// Minimal OpenRouter client (server side): chat completions, speech-to-text and key info.
// Retries rate limits and server errors; classifies errors so the UI can say
// what to do (bad key, no credits, wrong model) instead of a raw status code.

export const BASE_URL = 'https://openrouter.ai/api/v1';

export class OpenRouterError extends Error {
  constructor(message, { status = 0, kind = 'unknown', retryable = false, fatal = false } = {}) {
    super(message);
    this.name = 'OpenRouterError';
    this.status = status;
    this.kind = kind;
    this.retryable = retryable;
    // fatal = retrying or continuing the session will keep failing
    this.fatal = fatal;
  }
}

export function classifyError(status, body) {
  const err = body?.error || {};
  const raw = typeof err === 'string' ? err : err.message || '';
  const code = Number(err.code) || status;
  const msg = raw || `HTTP ${code}`;
  if (code === 401) {
    return new OpenRouterError('OpenRouter rejected the server key (OPENROUTER_API_KEY).', { status: code, kind: 'auth', fatal: true });
  }
  if (code === 402) {
    return new OpenRouterError('The OpenRouter account is out of credits. Add credits at openrouter.ai/credits.', { status: code, kind: 'credits', fatal: true });
  }
  if (code === 403) {
    return new OpenRouterError(`OpenRouter refused the request: ${msg}`, { status: code, kind: 'forbidden', fatal: true });
  }
  if (code === 429) {
    return new OpenRouterError('Rate limited by OpenRouter. Retrying shortly.', { status: code, kind: 'rate', retryable: true });
  }
  if (code === 408 || code >= 500) {
    return new OpenRouterError(`OpenRouter or the model provider had a problem: ${msg}`, { status: code, kind: 'server', retryable: true });
  }
  if (code === 404 || (/model|endpoint/i.test(msg) && /(not a valid|not found|no endpoints|does not exist|not supported|unavailable)/i.test(msg))) {
    return new OpenRouterError(`Model problem: ${msg}. Check EXTRACT_MODEL, VERIFY_MODEL and STT_MODEL.`, { status: code, kind: 'model', fatal: true });
  }
  return new OpenRouterError(`OpenRouter error: ${msg}`, { status: code, kind: 'bad_request' });
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });

export async function request(path, { apiKey, body, method = 'POST', signal, fetchImpl, retries = 2, timeoutMs = 120000, backoffMs = 1000 }) {
  if (!apiKey) throw new OpenRouterError('OPENROUTER_API_KEY is not set on the server.', { kind: 'auth', fatal: true });
  const doFetch = fetchImpl || globalThis.fetch.bind(globalThis);
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new DOMException('Timed out', 'TimeoutError')), timeoutMs);
    const onAbort = () => ctrl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    let res;
    let data = null;
    try {
      res = await doFetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'X-Title': 'Fact Check Live',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
    } catch (e) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) throw e;
      const timedOut = e?.name === 'TimeoutError' || ctrl.signal.reason?.name === 'TimeoutError';
      lastErr = new OpenRouterError(timedOut ? 'The request to OpenRouter timed out.' : 'Could not reach OpenRouter. Check your connection.', {
        kind: 'network',
        retryable: true,
      });
      if (attempt < retries) {
        await sleep(backoffMs * 2 ** attempt, signal);
        continue;
      }
      throw lastErr;
    }
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);

    if (res.ok && !data?.error) return data;
    lastErr = classifyError(res.ok ? Number(data?.error?.code) || 500 : res.status, data);
    if (lastErr.retryable && attempt < retries) {
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 20) * 1000 : backoffMs * 1.5 * 2 ** attempt, signal);
      continue;
    }
    throw lastErr;
  }
  throw lastErr;
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  return '';
}

export async function chat({ apiKey, model, messages, tools, responseFormat, temperature, maxTokens, signal, fetchImpl }) {
  const body = { model, messages };
  if (tools) body.tools = tools;
  if (responseFormat) body.response_format = responseFormat;
  if (temperature != null) body.temperature = temperature;
  if (maxTokens) body.max_tokens = maxTokens;
  const data = await request('/chat/completions', { apiKey, body, signal, fetchImpl });
  const choice = data?.choices?.[0];
  if (!choice) throw new OpenRouterError('The model returned no answer.', { kind: 'server', retryable: true });
  if (choice.error) throw classifyError(Number(choice.error.code) || 500, { error: choice.error });
  const message = choice.message || {};
  return {
    content: messageText(message.content),
    annotations: Array.isArray(message.annotations) ? message.annotations : [],
    usage: data.usage || {},
    cost: Number(data.usage?.cost) || 0,
    model: data.model || model,
    finishReason: choice.finish_reason,
  };
}

export async function transcribe({ apiKey, model, base64, format, language, signal, fetchImpl }) {
  const body = { model, input_audio: { data: base64, format } };
  if (language) body.language = language;
  const data = await request('/audio/transcriptions', { apiKey, body, signal, fetchImpl, timeoutMs: 60000 });
  return { text: typeof data?.text === 'string' ? data.text : '', cost: Number(data?.usage?.cost) || 0 };
}

export async function keyInfo({ apiKey, signal, fetchImpl }) {
  const data = await request('/key', { apiKey, method: 'GET', signal, fetchImpl, retries: 0, timeoutMs: 15000 });
  return data?.data || {};
}
