// Clicking the toolbar icon opens the side panel. Everything else (the checking
// pipeline, API calls) runs in the side panel page, which stays alive while open.
import { LEGACY_KEYS } from './lib/settings.js';

function enablePanelOnClick() {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('setPanelBehavior failed', err));
}

chrome.runtime.onInstalled.addListener((details) => {
  enablePanelOnClick();
  // Version 0.1 stored the user's own OpenRouter key; it is no longer used.
  if (details.reason === 'update') chrome.storage.local.remove([...LEGACY_KEYS]);
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(enablePanelOnClick);
