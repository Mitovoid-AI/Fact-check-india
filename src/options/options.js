import { DEFAULTS, loadSettings, saveSettings } from '../lib/settings.js';
import { CONFIG } from '../config.js';
import { createBackend, chromeSessionStore, SESSION_KEY } from '../lib/backend.js';

const form = document.getElementById('form');
const fields = ['audioLanguage', 'explainLanguage'];
const $ = (id) => document.getElementById(id);
const backend = createBackend({ url: CONFIG.supabaseUrl, key: CONFIG.supabaseKey, store: chromeSessionStore() });

function setStatus(node, text, kind) {
  node.textContent = text;
  node.className = `status${kind ? ` ${kind}` : ''}`;
}

function readForm() {
  const out = {};
  for (const f of fields) out[f] = $(f).value.trim();
  out.explainLanguage = out.explainLanguage || DEFAULTS.explainLanguage;
  return out;
}

async function fill() {
  const s = await loadSettings();
  for (const f of fields) $(f).value = String(s[f] ?? '');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  await saveSettings(readForm());
  setStatus($('saveStatus'), 'Saved.', 'ok');
  await fill();
});

// ---------- account and plan ----------

let pendingEmail = ''; // a code was sent to this address
let account = null;
const LIVE = ['authenticated', 'active', 'pending', 'halted', 'paused'];

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}

const show = (id, on) => ($(id).hidden = !on);

// Prices in India are in rupees, everywhere else in US dollars, picked from
// the computer's time zone.
const inIndia = () => ['Asia/Kolkata', 'Asia/Calcutta'].includes(Intl.DateTimeFormat().resolvedOptions().timeZone);
const currency = inIndia() ? 'INR' : 'USD';

function formatPrice(minor, cur) {
  const amount = (minor || 0) / 100;
  return cur === 'USD'
    ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: amount % 1 ? 2 : 0 }).format(amount)
    : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: amount % 1 ? 2 : 0 }).format(amount);
}

const PLAN_BLURB = {
  free: 'Try it on a speech or two',
  starter: 'For the odd debate or interview',
  pro: 'For following the news every week',
  max: 'For journalists and researchers',
};

// Rows of the plan table. What a plan covers follows from its minutes, so the
// ticks stay right if the minutes change.
const COVERS = [
  ['About one half-hour video a week', (p) => p.minutes >= 120],
  ['About three half-hour videos a week', (p) => p.minutes >= 360],
  ['About one half-hour video a day', (p) => p.minutes >= 900],
];
const EVERY_PLAN = [
  'Each claim checked on the web, with its sources',
  'Works from captions, or from the audio when there are none',
  'Hindi, English and other languages',
];

const mark = (yes) => h('span', { class: `mark ${yes ? 'yes' : 'no'}` }, h('span', { class: 'visually-hidden', text: yes ? 'Included' : 'Not included' }));

function formatMinutes(minutes) {
  if (minutes < 120) return `${minutes} minutes`;
  const hours = minutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hours`;
}

function formatDate(value) {
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
}

const planName = (id) => account?.plans?.find((p) => p.id === id)?.name || id;

function legalNotice() {
  const links = [];
  if (CONFIG.termsUrl) links.push(h('a', { href: CONFIG.termsUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Terms' }));
  if (CONFIG.privacyUrl) links.push(h('a', { href: CONFIG.privacyUrl, target: '_blank', rel: 'noopener noreferrer', text: 'Privacy Policy' }));
  if (!links.length) return;
  $('legal').replaceChildren('By signing in you agree to the ', ...links.flatMap((a, i) => (i ? [' and ', a] : [a])), '.');
}

async function renderAccount() {
  if (!backend.configured) {
    show('notConfigured', true);
    return;
  }
  show('accountSection', true);
  const session = await backend.getSession();
  show('emailForm', !session && !pendingEmail);
  show('codeForm', !session && !!pendingEmail);
  show('legal', !session && !!(CONFIG.termsUrl || CONFIG.privacyUrl));
  show('signedIn', !!session);
  if (!session) {
    account = null;
    show('planSection', false);
    show('adminSection', false);
    return;
  }
  $('who').textContent = session.user?.email || '';
  try {
    account = await backend.account();
    renderPlan();
  } catch (e) {
    setStatus($('accountStatus'), e.message, 'bad');
  }
}

function subscriptionLine(sub) {
  if (!sub) return null;
  const name = planName(sub.plan_id);
  const until = sub.current_end ? formatDate(sub.current_end) : null;
  switch (sub.status) {
    case 'created':
      return /^https:\/\//.test(sub.short_url || '')
        ? ['Payment not finished. ', h('a', { href: sub.short_url, target: '_blank', rel: 'noopener noreferrer', text: 'Continue to payment' })]
        : ['Payment not finished.'];
    case 'authenticated':
    case 'active':
      if (sub.cancel_requested) return [`Cancelled. ${name} stays until ${until || 'the end of the paid month'}, then you move to Free.`];
      return [until ? `${name} renews on ${until}, charged through Razorpay.` : `${name} is active.`];
    case 'pending':
      return [`The last ${name} payment failed. Razorpay will try again, and ${name} stays active meanwhile.`];
    case 'halted':
      return ['Payments failed, so the subscription is on hold and you are on the Free plan. Cancel it, then choose a plan again.'];
    case 'paused':
      return [`Your ${name} subscription is paused.`];
    default:
      return null;
  }
}

function renderPlan() {
  const a = account;
  show('planSection', true);
  show('adminSection', !!a.is_admin);
  const limit = Math.floor(a.seconds_limit / 60);
  const used = Math.min(limit, Math.floor(a.seconds_used / 60));
  $('planNow').replaceChildren(h('b', { text: `${a.plan.name} plan` }), `: ${used} of ${limit} minutes used this month.`);
  $('planMeter').style.width = `${a.seconds_limit ? Math.min(100, (a.seconds_used / a.seconds_limit) * 100) : 100}%`;
  $('planResets').textContent = `Minutes reset on ${formatDate(a.resets_on)}.`;

  const sub = a.subscription;
  const line = subscriptionLine(sub);
  show('subLine', !!line);
  if (line) $('subLine').replaceChildren(...line);
  const live = !!sub && LIVE.includes(sub.status);
  show('cancelSub', !!sub && !sub.cancel_requested && (live || sub.status === 'created'));

  const plans = a.plans || [];
  const sellable = (p) => (currency === 'USD' ? p.purchasable_usd : p.purchasable);
  const col = (p) => [p.popular ? 'pop' : '', p.id === a.plan.id ? 'is-current' : ''].filter(Boolean).join(' ') || null;
  const action = (p) => {
    if (p.id === a.plan.id) return h('button', { class: 'cta', type: 'button', disabled: true, text: 'Your plan' });
    if (!((p.price_paise || 0) > 0) || live) return null;
    if (!sellable(p)) return h('button', { class: 'cta', type: 'button', disabled: true, text: 'Opens soon', title: 'Payments open soon.' });
    return h('button', { class: `cta${p.popular ? ' primary' : ''}`, type: 'button', text: `Choose ${p.name}`, onclick: (e) => choosePlan(p, e.currentTarget) });
  };
  const row = (label, cell) => h('tr', {}, h('th', { scope: 'row', text: label }), plans.map((p) => h('td', { class: col(p) }, cell(p))));
  const group = (label) => h('tr', { class: 'plan-group' }, h('th', { scope: 'rowgroup', colspan: plans.length + 1 }, h('span', { text: label })));

  const head = h(
    'tr',
    {},
    h('td'),
    plans.map((p) =>
      h(
        'th',
        { scope: 'col', class: col(p) },
        h(
          'span',
          { class: 'plan-top' },
          h('span', { class: 'plan-name', text: p.name }),
          p.popular ? h('span', { class: 'badge', text: 'Popular' }) : null
        ),
        h('span', { class: 'price' }, h('span', { class: 'amount', text: formatPrice(currency === 'USD' ? p.price_usd_cents : p.price_paise, currency) }), h('span', { class: 'per', text: '/month' })),
        h('span', { class: 'blurb', text: PLAN_BLURB[p.id] || '' }),
        action(p)
      )
    )
  );
  const body = [
    group('Each month'),
    row('Video checked', (p) => formatMinutes(p.minutes)),
    ...COVERS.map(([label, test]) => row(label, (p) => mark(test(p)))),
    group('In every plan'),
    ...EVERY_PLAN.map((label) => row(label, () => mark(true))),
    row('Monthly, cancel any time', (p) => ((p.price_paise || 0) > 0 ? mark(true) : 'No payment')),
  ];
  const foot = plans.some((p) => action(p) && p.id !== a.plan.id) ? h('tfoot', {}, h('tr', {}, h('td'), plans.map((p) => h('td', { class: col(p) }, p.id === a.plan.id ? null : action(p))))) : null;
  $('planTable').replaceChildren(h('thead', {}, head), h('tbody', {}, body), foot);
  show('planNote', live && plans.some((p) => sellable(p) && p.id !== a.plan.id));
}

async function choosePlan(plan, button) {
  button.disabled = true;
  setStatus($('planStatus'), 'Opening the payment page…');
  try {
    const { url } = await backend.subscribe(plan.id, currency);
    if (!/^https:\/\//.test(url || '')) throw new Error('The payment link looks wrong. Try again.');
    await chrome.tabs.create({ url });
    setStatus($('planStatus'), `Finish paying in the new tab. Your plan changes to ${plan.name} here once Razorpay confirms the payment, usually within a minute.`, 'ok');
  } catch (e) {
    setStatus($('planStatus'), e.message, 'bad');
  } finally {
    button.disabled = false;
  }
}

$('cancelSub').addEventListener('click', async () => {
  const sub = account?.subscription;
  if (!sub) return;
  const name = planName(sub.plan_id);
  const paidMonth = (sub.status === 'active' || sub.status === 'pending') && sub.current_end;
  const question = paidMonth
    ? `Cancel your ${name} subscription? You keep ${name} until ${formatDate(sub.current_end)}, then move to Free. Nothing more will be charged.`
    : `Cancel your ${name} subscription?`;
  if (!confirm(question)) return;
  $('cancelSub').disabled = true;
  setStatus($('planStatus'), 'Cancelling…');
  try {
    const res = await backend.cancelSubscription();
    account = { ...account, ...res.account };
    renderPlan();
    setStatus($('planStatus'), 'Subscription cancelled.', 'ok');
  } catch (e) {
    setStatus($('planStatus'), e.message, 'bad');
  } finally {
    $('cancelSub').disabled = false;
  }
});

async function sendCode(email, button) {
  button.disabled = true;
  setStatus($('accountStatus'), 'Sending the code…');
  try {
    await backend.requestCode(email);
    pendingEmail = email.trim();
    $('codeHelp').textContent = `We sent a code to ${pendingEmail}. It can take a minute to arrive; check the spam folder too.`;
    setStatus($('accountStatus'), '');
    await renderAccount();
    $('code').focus();
  } catch (e) {
    setStatus($('accountStatus'), e.message, 'bad');
  } finally {
    button.disabled = false;
  }
}

$('emailForm').addEventListener('submit', (e) => {
  e.preventDefault();
  sendCode($('email').value, $('sendCode'));
});

$('resendCode').addEventListener('click', () => sendCode(pendingEmail, $('resendCode')));

$('changeEmail').addEventListener('click', async () => {
  pendingEmail = '';
  setStatus($('accountStatus'), '');
  await renderAccount();
  $('email').focus();
});

$('codeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('verifyCode').disabled = true;
  setStatus($('accountStatus'), 'Checking the code…');
  try {
    await backend.verifyCode(pendingEmail, $('code').value);
    pendingEmail = '';
    $('code').value = '';
    setStatus($('accountStatus'), 'Signed in.', 'ok');
    await renderAccount();
  } catch (err) {
    setStatus($('accountStatus'), err.message, 'bad');
  } finally {
    $('verifyCode').disabled = false;
  }
});

$('signOut').addEventListener('click', async () => {
  await backend.signOut();
  setStatus($('accountStatus'), 'Signed out.');
  await renderAccount();
});

// Back from the payment tab, or signed in/out in another extension page.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) renderAccount();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SESSION_KEY]) renderAccount();
});

legalNotice();
renderAccount();
fill();
