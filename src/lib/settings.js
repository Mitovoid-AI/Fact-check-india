// Settings live in chrome.storage.local: they stay on this machine and are not synced.
export const DEFAULTS = Object.freeze({
  apiKey: '',
  extractModel: 'google/gemini-3.8-flash',
  verifyModel: 'google/gemini-3.8-flash',
  sttModel: 'elevenlabs/scribe-v2',
  explainLanguage: 'English',
  audioLanguage: '', // ISO-639-1 code, '' = auto-detect
  maxSearches: 3,
});

export async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

export async function saveSettings(patch) {
  await chrome.storage.local.set(patch);
}

export function onSettingsChanged(callback) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local') callback(changes);
  });
}
