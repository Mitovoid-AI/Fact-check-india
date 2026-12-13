// Pricing: rupees in India, US dollars elsewhere. The default follows the
// visitor's time zone; the buttons switch it and the choice is remembered.
(() => {
  const root = document.querySelector('.pricing');
  if (!root) return;
  const KEY = 'fclPriceRegion';
  let cur = null;
  try {
    cur = localStorage.getItem(KEY);
  } catch {
    cur = null;
  }
  if (cur !== 'INR' && cur !== 'USD') {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    cur = tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta' ? 'INR' : 'USD';
  }
  function show(c, save) {
    for (const b of root.querySelectorAll('[data-cur]')) b.setAttribute('aria-pressed', String(b.dataset.cur === c));
    for (const el of root.querySelectorAll('[data-inr]')) el.textContent = c === 'USD' ? el.dataset.usd : el.dataset.inr;
    if (!save) return;
    try {
      localStorage.setItem(KEY, c);
    } catch {
      // Private windows may refuse storage; the choice then lasts for this visit.
    }
  }
  root.querySelector('.region').hidden = false;
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-cur]');
    if (b) show(b.dataset.cur, true);
  });
  show(cur, false);
})();
