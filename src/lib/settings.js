// Settings live in chrome.storage.local: they stay on this machine and are not synced.
// Models and search depth are chosen on the server (Edge Function secrets).
export const DEFAULTS = Object.freeze({
  explainLanguage: 'English',
  audioLanguage: '', // ISO-639-1 code, '' = auto-detect
});

// Left over from the version where users pasted their own OpenRouter key.
export const LEGACY_KEYS = Object.freeze(['apiKey', 'extractModel', 'verifyModel', 'sttModel', 'maxSearches']);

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
