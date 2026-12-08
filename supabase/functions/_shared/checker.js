// The three model calls a checking session needs, wired to OpenRouter with the
// server's key. `config` = { apiKey, extractModel, verifyModel, sttModel, maxSearches }.
import { chat, transcribe, OpenRouterError } from './openrouter.js';
import { parseJsonLoose } from './json.js';
import { extractMessages, verifyMessages, EXTRACT_SCHEMA } from './prompts.js';
import { normalizeVerdict } from './grounding.js';

const today = () => new Date().toISOString().slice(0, 10);

export function createChecker({ config, fetchImpl } = {}) {
  const settings = () => config;

  async function extractClaims({ video, contextLines, newLines, maxClaims = 5, signal }) {
    const s = settings();
    const messages = extractMessages({ video, contextLines, newLines, maxClaims });
    const base = { apiKey: s.apiKey, model: s.extractModel, messages, temperature: 0.2, maxTokens: 2000, signal, fetchImpl };
    let res;
    try {
      res = await chat({ ...base, responseFormat: EXTRACT_SCHEMA });
    } catch (e) {
      // Some providers reject strict JSON schemas; the prompt alone asks for JSON.
      if (e instanceof OpenRouterError && e.kind === 'bad_request') res = await chat(base);
      else throw e;
    }
    let parsed;
    try {
      parsed = parseJsonLoose(res.content);
    } catch {
      throw new OpenRouterError('The claim-finding model did not return valid JSON.', { kind: 'bad_output' });
    }
    return { claims: parsed, cost: res.cost };
  }

  async function verifyClaim({ claim, video, language, signal }) {
    const s = settings();
    const messages = verifyMessages({ claim, video, language, today: today() });
    const tools = [
      {
        type: 'openrouter:web_search',
        parameters: { max_results: 5, max_uses: Math.max(1, Number(s.maxSearches) || 3) },
      },
    ];
    let cost = 0;
    let lastErr;
    // One retry when the answer is not parseable JSON.
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await chat({ apiKey: s.apiKey, model: s.verifyModel, messages, tools, temperature: 0.1, maxTokens: 2500, signal, fetchImpl });
      cost += res.cost;
      try {
        const raw = parseJsonLoose(res.content);
        return { result: normalizeVerdict(raw, res.annotations), cost };
      } catch (e) {
        lastErr = e;
      }
    }
    const err = new OpenRouterError(`The checking model did not return a usable answer (${lastErr?.message || 'no JSON'}).`, { kind: 'bad_output' });
    err.cost = cost;
    throw err;
  }

  async function transcribeChunk({ base64, format, language, signal }) {
    const s = settings();
    return transcribe({ apiKey: s.apiKey, model: s.sttModel, base64, format, language: language || undefined, signal, fetchImpl });
  }

  return { extractClaims, verifyClaim, transcribe: transcribeChunk };
}
