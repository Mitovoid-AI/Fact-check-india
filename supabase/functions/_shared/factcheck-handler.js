// POST /functions/v1/factcheck: the extension's only way to the AI models.
// Checks the user's sign-in, reserves usage against their plan, calls
// OpenRouter with the server's key, then records the cost (or gives the
// reservation back if the call failed).
//
// Body: { task: 'extract', video, contextLines, newLines, seconds }
//     | { task: 'verify', video, claim: { claim, quote, speaker }, language }
//     | { task: 'transcribe', base64, format, seconds, language }
// Every success also returns `account` (plan and minutes used) for the UI.
import { CORS_HEADERS, HttpError, json, errorResponse, readJson, bearer, str, clampInt } from './http.js';
import { OpenRouterError } from './openrouter.js';

export const LIMITS = Object.freeze({
  body: 1_000_000,
  newLines: 20_000,
  contextLines: 10_000,
  claim: 600,
  base64: 600_000, // about 450 KB of audio; a 15 s chunk at 32 kbps is ~60 KB
  extractSeconds: [10, 120], // a captions window is ~60 s (90 at most), an audio window ~28 s
  audioSeconds: [1, 20], // chunks are 15 s
  maxClaims: 5,
});

const AUDIO_FORMATS = new Set(['webm', 'ogg', 'mp3', 'wav', 'm4a', 'mp4']);

function cleanVideo(v) {
  const video = v && typeof v === 'object' ? v : {};
  const url = str(video.url, 500);
  return {
    title: str(video.title, 300),
    channel: str(video.channel, 200),
    url: /^https?:\/\//i.test(url) ? url : '',
    publishDate: str(video.publishDate, 40) || null,
    isLive: video.isLive === true,
    description: str(video.description, 600),
  };
}

// The language goes into the prompt, so only plain language names pass.
function cleanLanguage(v) {
  const s = str(v, 40);
  return /^[\p{L}\p{M} ()'-]+$/u.test(s) ? s : 'English';
}

function cleanAudioLanguage(v) {
  const s = str(v, 3).toLowerCase();
  return /^[a-z]{2,3}$/.test(s) ? s : undefined;
}

function refusal(q) {
  const account = q.account || {};
  if (q.reason === 'quota') {
    const minutes = Math.round((account.seconds_limit || 0) / 60);
    const plan = account.plan?.name ? `${account.plan.name} plan` : 'plan';
    const resets = account.resets_on
      ? new Date(`${account.resets_on}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
      : 'next month';
    return new HttpError(402, 'quota', `You've used all ${minutes} minutes of your ${plan} this month. Upgrade for more, or wait until ${resets}.`, { account });
  }
  if (q.reason === 'limit') {
    return new HttpError(429, 'limit', 'Too many requests for the minutes checked so far. Let the video play on, then try again.', { account });
  }
  return new HttpError(403, 'no_account', 'No account was found for this sign-in. Sign out and in again.');
}

// What the extension is told when the AI call fails. Configuration problems
// (bad server key, no credits, wrong model) are logged for the operator and
// shown to users as a temporary outage.
function upstreamFailure(e, log) {
  if (e?.name === 'AbortError') return new HttpError(499, 'aborted', 'Request cancelled.');
  if (e instanceof OpenRouterError) {
    if (e.fatal) {
      log('OpenRouter configuration problem:', e.message);
      return new HttpError(503, 'service', 'Fact-checking is unavailable right now. Please try again later.');
    }
    if (e.kind === 'bad_output') return new HttpError(502, 'bad_output', e.message);
    log('OpenRouter call failed:', e.kind, e.message);
    return new HttpError(502, 'upstream', 'The AI service had a problem. Trying again usually works.');
  }
  return e;
}

export function createFactcheckHandler({ supa, checker, log = console.error }) {
  async function metered(user, kind, amount, run) {
    const q = await supa.rpc('fc_consume', { p_user: user.id, p_kind: kind, p_amount: amount });
    if (!q?.ok) throw refusal(q || {});
    let out;
    try {
      out = await run();
    } catch (e) {
      const settled = await Promise.allSettled([
        supa.rpc('fc_refund', { p_user: user.id, p_kind: kind, p_amount: amount }),
        supa.rpc('fc_record', { p_user: user.id, p_kind: kind, p_amount: 0, p_cost: Number(e?.cost) || 0, p_verdict: null, p_failed: true }),
      ]);
      for (const s of settled) if (s.status === 'rejected') log('Could not undo usage:', s.reason);
      throw upstreamFailure(e, log);
    }
    try {
      await supa.rpc('fc_record', {
        p_user: user.id,
        p_kind: kind,
        p_amount: amount,
        p_cost: Number(out.cost) || 0,
        p_verdict: out.result?.verdict ?? null,
        p_failed: false,
      });
    } catch (e) {
      log('Could not record usage:', e);
    }
    return { out, account: q.account };
  }

  return async function handle(req) {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
    try {
      if (req.method !== 'POST') throw new HttpError(405, 'method', 'Use POST.');
      const user = await supa.getUser(bearer(req));
      if (!user) throw new HttpError(401, 'auth', 'Sign in to check videos.');
      const body = await readJson(req, LIMITS.body);
      const signal = req.signal;

      if (body.task === 'extract') {
        const newLines = str(body.newLines, LIMITS.newLines);
        if (!newLines) throw new HttpError(400, 'bad_request', 'newLines is required.');
        const seconds = clampInt(body.seconds, ...LIMITS.extractSeconds);
        const { out, account } = await metered(user, 'extract', seconds, () =>
          checker.extractClaims({
            video: cleanVideo(body.video),
            contextLines: str(body.contextLines, LIMITS.contextLines),
            newLines,
            maxClaims: LIMITS.maxClaims,
            signal,
          })
        );
        const claims = Array.isArray(out.claims?.claims) ? { claims: out.claims.claims.slice(0, LIMITS.maxClaims) } : out.claims;
        return json(200, { claims, account });
      }

      if (body.task === 'verify') {
        const c = body.claim && typeof body.claim === 'object' ? body.claim : {};
        const claim = { claim: str(c.claim, LIMITS.claim), quote: str(c.quote, LIMITS.claim), speaker: str(c.speaker, 120) || null };
        if (!claim.claim) throw new HttpError(400, 'bad_request', 'claim.claim is required.');
        const { out, account } = await metered(user, 'verify', 1, () =>
          checker.verifyClaim({ claim, video: cleanVideo(body.video), language: cleanLanguage(body.language), signal })
        );
        return json(200, { result: out.result, account });
      }

      if (body.task === 'transcribe') {
        const base64 = typeof body.base64 === 'string' ? body.base64 : '';
        if (!base64 || base64.length > LIMITS.base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
          throw new HttpError(400, 'bad_request', 'Audio must be base64 and at most about 450 KB.');
        }
        const format = AUDIO_FORMATS.has(body.format) ? body.format : 'webm';
        const seconds = clampInt(body.seconds, ...LIMITS.audioSeconds);
        const { out, account } = await metered(user, 'audio', seconds, () =>
          checker.transcribe({ base64, format, language: cleanAudioLanguage(body.language), signal })
        );
        return json(200, { text: out.text, account });
      }

      throw new HttpError(400, 'bad_request', 'Unknown task.');
    } catch (e) {
      return errorResponse(e, log);
    }
  };
}
