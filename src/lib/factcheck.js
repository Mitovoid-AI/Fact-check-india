// The three model calls the session needs. They go to the Fact Check Live
// server (the factcheck Edge Function), which holds the AI key, builds the
// prompts and counts usage against the user's plan.
import { BackendError } from './backend.js';

export function createApi({ backend, getSettings, onAccount }) {
  const settings = () => (typeof getSettings === 'function' ? getSettings() : getSettings) || {};

  async function call(body, signal) {
    try {
      const data = (await backend.callFunction('factcheck', body, { signal })) || {};
      if (data.account) onAccount?.(data.account);
      return data;
    } catch (e) {
      if (e?.account) onAccount?.(e.account);
      throw e;
    }
  }

  async function extractClaims({ video, contextLines, newLines, seconds, signal }) {
    const data = await call({ task: 'extract', video, contextLines, newLines, seconds }, signal);
    return { claims: data.claims, cost: 0 };
  }

  async function verifyClaim({ claim, video, signal }) {
    const data = await call(
      {
        task: 'verify',
        video,
        claim: { claim: claim.claim, quote: claim.quote || '', speaker: claim.speaker || null },
        language: settings().explainLanguage,
      },
      signal
    );
    if (!data.result) throw new BackendError('The server returned no verdict.', { kind: 'bad_output' });
    return { result: data.result, cost: 0 };
  }

  async function transcribe({ base64, format, seconds, signal }) {
    const data = await call({ task: 'transcribe', base64, format, seconds, language: settings().audioLanguage || undefined }, signal);
    return { text: typeof data.text === 'string' ? data.text : '', cost: 0 };
  }

  return { extractClaims, verifyClaim, transcribe };
}
