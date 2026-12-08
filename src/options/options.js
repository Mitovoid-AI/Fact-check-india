import { DEFAULTS, loadSettings, saveSettings } from '../lib/settings.js';
import { keyInfo } from '../lib/openrouter.js';

const form = document.getElementById('form');
const fields = ['apiKey', 'extractModel', 'verifyModel', 'sttModel', 'audioLanguage', 'explainLanguage', 'maxSearches'];
const $ = (id) => document.getElementById(id);

function setStatus(node, text, kind) {
  node.textContent = text;
  node.className = `status${kind ? ` ${kind}` : ''}`;
}

function readForm() {
  const out = {};
  for (const f of fields) out[f] = $(f).value.trim();
  out.maxSearches = Number(out.maxSearches) || DEFAULTS.maxSearches;
  for (const m of ['extractModel', 'verifyModel', 'sttModel']) out[m] = out[m] || DEFAULTS[m];
  out.explainLanguage = out.explainLanguage || DEFAULTS.explainLanguage;
  return out;
}

async function fill() {
  const s = await loadSettings();
  for (const f of fields) $(f).value = String(s[f] ?? '');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const values = readForm();
  if (values.apiKey && !/^sk-or-/.test(values.apiKey)) {
    setStatus($('saveStatus'), 'That does not look like an OpenRouter key (they start with sk-or-). Saved anyway.', 'bad');
  } else {
    setStatus($('saveStatus'), 'Saved.', 'ok');
  }
  await saveSettings(values);
  await fill();
});

$('toggleKey').addEventListener('click', () => {
  const input = $('apiKey');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('toggleKey').textContent = show ? 'Hide' : 'Show';
  $('toggleKey').setAttribute('aria-pressed', String(show));
});

$('checkKey').addEventListener('click', async () => {
  const key = $('apiKey').value.trim();
  const status = $('keyStatus');
  if (!key) {
    setStatus(status, 'Paste a key first.', 'bad');
    return;
  }
  setStatus(status, 'Checking…');
  try {
    const info = await keyInfo({ apiKey: key });
    const parts = ['The key works.'];
    if (info.limit_remaining != null) parts.push(`Credit left on this key: $${Number(info.limit_remaining).toFixed(2)}.`);
    else parts.push('This key has no spending limit set.');
    if (info.is_free_tier) parts.push('The account is on the free tier, so paid models will fail until credits are added.');
    setStatus(status, parts.join(' '), 'ok');
  } catch (err) {
    setStatus(status, err.message || String(err), 'bad');
  }
});

$('resetModels').addEventListener('click', () => {
  for (const m of ['extractModel', 'verifyModel', 'sttModel']) $(m).value = DEFAULTS[m];
  setStatus($('saveStatus'), 'Default models restored. Press Save settings to keep them.');
});

fill();
