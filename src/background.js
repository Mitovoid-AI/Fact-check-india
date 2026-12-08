// Clicking the toolbar icon opens the side panel. Everything else (the checking
// pipeline, API calls) runs in the side panel page, which stays alive while open.
function enablePanelOnClick() {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('setPanelBehavior failed', err));
}

chrome.runtime.onInstalled.addListener((details) => {
  enablePanelOnClick();
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(enablePanelOnClick);
