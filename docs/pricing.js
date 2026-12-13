// Pricing: rupees for visitors in India, US dollars for everyone else, picked
// from the visitor's time zone. Without JavaScript the page shows rupees.
(() => {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') return;
  for (const el of document.querySelectorAll('[data-usd]')) el.textContent = el.dataset.usd;
})();
