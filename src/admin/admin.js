// Admin dashboard: one call to the admin_stats database function (which
// refuses anyone not marked as admin), rendered as figures, charts and tables.
// All text from the server is inserted with textContent.
import { CONFIG } from '../config.js';
import { createBackend, chromeSessionStore, SESSION_KEY } from '../lib/backend.js';
import { VERDICTS, VERDICT_LABEL } from '../lib/verdict.js';
import { bucketDays, renderColumnChart } from './chart.js';

const backend = createBackend({ url: CONFIG.supabaseUrl, key: CONFIG.supabaseKey, store: chromeSessionStore() });
const $ = (id) => document.getElementById(id);

// ---------- formatting (India: lakh/crore grouping) ----------

const inrFull = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const inrCompact = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', notation: 'compact', maximumFractionDigits: 1 });
const count = new Intl.NumberFormat('en-IN');
const countCompact = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 });

const rupees = (paise) => inrFull.format(Math.round(Number(paise) || 0) / 100);
const rupeesAxis = (paise) => (paise >= 100000 * 100 ? inrCompact.format(paise / 100) : inrFull.format(paise / 100));
const minutes = (seconds) => count.format(Math.round((Number(seconds) || 0) / 60));
const usd = (v) => `US$${(Number(v) || 0).toFixed(2)}`;
const pct = (x) => `${(Math.round((Number(x) || 0) * 1000) / 10).toFixed(1)}%`;
const minutesAxis = (m) => (m >= 10000 ? countCompact.format(m) : count.format(m));

function istToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function longDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

// ---------- small DOM helpers ----------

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

function fillTable(table, columns, rows, emptyText) {
  table.replaceChildren();
  const head = table.createTHead().insertRow();
  for (const c of columns) head.append(h('th', { class: c.num ? 'num' : null, text: c.title }));
  const body = table.createTBody();
  if (!rows.length) {
    const td = body.insertRow().insertCell();
    td.colSpan = columns.length;
    td.className = 'none';
    td.textContent = emptyText;
    return;
  }
  for (const r of rows) {
    const tr = body.insertRow();
    for (const c of columns) {
      const td = tr.insertCell();
      td.textContent = c.value(r);
      if (c.num) td.className = 'num';
      if (c.cls) td.className = c.cls;
    }
  }
}

function notice(...parts) {
  $('notice').replaceChildren(...parts);
  $('notice').hidden = false;
}

// ---------- rendering ----------

let stats = null;

function kpi(label, value, sub) {
  return h('div', { class: 'kpi' }, h('dt', { text: label }), h('dd', { text: value }), sub ? h('dd', { class: 'sub', text: sub }) : null);
}

function render() {
  const s = stats;
  const r = s.revenue;
  $('rangeText').textContent = `${longDate(s.from)} – ${longDate(s.to)}, India time`;

  $('heroValue').textContent = rupees(r.net_paise);
  $('heroSub').textContent = `${rupees(r.gross_paise)} charged in ${count.format(r.payments)} payment${r.payments === 1 ? '' : 's'}, minus ${rupees(r.refunds_paise)} refunded and ${rupees(r.fees_paise)} in Razorpay fees.`;

  const minutesUsed = Math.round(s.usage.seconds / 60);
  $('kpis').replaceChildren(
    kpi('Monthly recurring revenue', rupees(r.mrr_paise), `${count.format(s.subscriptions.active)} active subscription${s.subscriptions.active === 1 ? '' : 's'}`),
    kpi('Paying users', count.format(s.users.paying), `${pct(s.users.conversion)} of ${count.format(s.users.total)} accounts`),
    kpi('New accounts', count.format(s.users.new), `${count.format(s.users.active)} accounts checked videos`),
    kpi('Minutes checked', minutes(s.usage.seconds), `${count.format(s.usage.checks)} claims checked`),
    kpi('AI cost', rupees(s.costs.ai_paise), `${usd(s.costs.ai_usd)}${minutesUsed ? `, ${rupees(s.costs.ai_paise / minutesUsed)} a minute` : ''}`),
    kpi('Margin', rupees(s.costs.margin_paise), 'Net revenue minus AI cost')
  );

  const rev = bucketDays(r.daily, ['gross_paise']);
  const per = { day: 'Per day', week: 'Per week', month: 'Per month' }[rev.unit];
  const chart = (id, buckets, field, opts, sub) => {
    $(id).querySelector('[data-sub]').textContent = sub;
    renderColumnChart($(id).querySelector('.chart'), { points: buckets.map((b) => ({ label: b.label, title: b.title, value: b[field] })), ...opts });
  };
  chart('chartRevenue', rev.buckets, 'gross_paise', { format: rupees, axisFormat: rupeesAxis, name: 'Revenue charged' }, `${per}, before refunds and fees`);
  chart('chartSignups', bucketDays(s.users.daily_signups, ['count']).buckets, 'count', { format: (v) => count.format(v), name: 'New accounts', integer: true }, per);
  const usage = bucketDays(s.usage.daily, ['seconds', 'cost_usd']).buckets.map((b) => ({ ...b, minutes: Math.round(b.seconds / 60), cost_paise: Math.round(b.cost_usd * s.usd_inr * 100) }));
  chart('chartMinutes', usage, 'minutes', { format: (v) => `${count.format(v)} min`, axisFormat: minutesAxis, name: 'Minutes of video checked', integer: true }, per);
  chart('chartCost', usage, 'cost_paise', { format: rupees, axisFormat: rupeesAxis, name: 'AI cost in rupees' }, `${per}, OpenRouter cost at ₹${s.usd_inr} per US$`);

  // Verdicts: one bar per verdict, in the verdict order, on one baseline.
  const v = s.usage.verdicts;
  const total = VERDICTS.reduce((t, k) => t + (Number(v[k]) || 0), 0);
  const max = Math.max(1, ...VERDICTS.map((k) => Number(v[k]) || 0));
  $('verdictSub').textContent = total ? `${count.format(total)} claims checked. "Can't verify" is the cautious answer when sources are thin.` : 'No claims checked in this range.';
  $('verdicts').replaceChildren(
    ...VERDICTS.map((k) => {
      const n = Number(v[k]) || 0;
      return h(
        'li',
        {},
        h('span', {}, h('span', { class: `stamp v-${k}`, text: VERDICT_LABEL[k] })),
        h('div', { class: 'hbar' }, n ? h('i', { style: `width:${(n / max) * 80}%` }) : null, h('span', { text: `${count.format(n)}${total ? ` · ${pct(n / total)}` : ''}` }))
      );
    })
  );

  fillTable(
    $('byPlan'),
    [
      { title: 'Plan', value: (x) => x.name },
      { title: 'Payments', value: (x) => count.format(x.payments), num: true },
      { title: 'Charged', value: (x) => rupees(x.gross_paise), num: true },
    ],
    r.by_plan,
    'No payments in this range.'
  );
  const statusOrder = ['active', 'authenticated', 'pending', 'halted', 'paused', 'created', 'cancelled', 'completed', 'expired'];
  const statusText = {
    active: 'Active',
    authenticated: 'Paid, starting',
    pending: 'Payment being retried',
    halted: 'On hold (payments failed)',
    paused: 'Paused',
    created: 'Started, never paid',
    cancelled: 'Cancelled',
    completed: 'Completed',
    expired: 'Expired',
  };
  const byStatus = Object.entries(s.subscriptions.by_status || {}).sort((a, b) => statusOrder.indexOf(a[0]) - statusOrder.indexOf(b[0]));
  fillTable(
    $('byStatus'),
    [
      { title: 'Status', value: ([k]) => statusText[k] || k },
      { title: 'Subscriptions', value: ([, n]) => count.format(n), num: true },
    ],
    byStatus,
    'No subscriptions yet.'
  );
  fillTable(
    $('topUsers'),
    [
      { title: 'Account', value: (x) => x.email || '(deleted)', cls: 'email' },
      { title: 'Plan', value: (x) => x.plan || x.plan_id },
      { title: 'Minutes', value: (x) => minutes(x.seconds), num: true },
      { title: 'Claims', value: (x) => count.format(x.checks), num: true },
      { title: 'AI cost', value: (x) => `${rupees(Number(x.cost_usd) * s.usd_inr * 100)} (${usd(x.cost_usd)})`, num: true },
    ],
    s.top_users,
    'No usage in this range.'
  );

  $('footNote').textContent =
    `Revenue is what Razorpay charged, in rupees; fees are Razorpay's, including GST on the fee. No GST you may owe on your own sales is deducted. ` +
    `AI cost is what OpenRouter reported for each call, converted at ₹${s.usd_inr} per US$ (change it in the app_config table). ` +
    `${count.format(s.subscriptions.churned)} subscription${s.subscriptions.churned === 1 ? '' : 's'} ended or went on hold in this range.`;
}

// ---------- loading ----------

let loading = 0;
async function load() {
  const days = Number(document.querySelector('input[name="range"]:checked')?.value) || 30;
  const to = istToday();
  const from = addDays(to, -(days - 1));
  const ticket = ++loading;
  $('content').classList.add('loading');
  $('reload').disabled = true;
  try {
    const data = await backend.adminStats(from, to);
    if (ticket !== loading) return;
    stats = data;
    $('notice').hidden = true;
    $('content').hidden = false;
    render();
  } catch (e) {
    if (ticket !== loading) return;
    if (e.kind === 'auth') {
      notice(h('p', { text: 'Sign in first: open the extension’s Settings page and sign in with your admin email.' }), h('p', {}, h('button', { class: 'primary small', type: 'button', text: 'Open Settings', onclick: () => chrome.runtime.openOptionsPage() })));
    } else if (e.kind === 'forbidden') {
      const session = await backend.getSession();
      const email = (session?.user?.email || 'you@example.com').replace(/'/g, "''");
      notice(
        h('p', { text: 'This account is not an admin. To make it one, run this in the Supabase SQL editor, then press Refresh:' }),
        h('pre', { text: `update public.profiles set is_admin = true where email = '${email}';` })
      );
    } else {
      notice(h('p', { text: e.message || String(e) }));
    }
  } finally {
    if (ticket === loading) {
      $('content').classList.remove('loading');
      $('reload').disabled = false;
    }
  }
}

async function init() {
  if (!backend.configured) {
    notice(h('p', { text: 'This copy of the extension is not connected to a server yet. Fill in src/config.js (see "Set up the backend" in the README).' }));
    $('reload').disabled = true;
    return;
  }
  const session = await backend.getSession();
  $('who').textContent = session?.user?.email ? `Signed in as ${session.user.email}` : '';
  await load();
}

$('range').addEventListener('change', load);
$('reload').addEventListener('click', load);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[SESSION_KEY]) init();
});
let resizeTimer = null;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => stats && !$('content').hidden && render(), 150);
}).observe(document.querySelector('.charts'));

init();
