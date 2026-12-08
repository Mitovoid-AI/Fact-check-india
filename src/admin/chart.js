// A small column chart for the admin dashboard, plus the pure helpers it
// needs (bucketing days, axis ticks). No library: hairline grid, bars at most
// 24px wide with a 4px rounded top and a square base, a 2px gap between
// touching bars, one tooltip that follows the pointer or the arrow keys, and
// a table view under every chart. Labels are inserted as text, never HTML.

const SVG = 'http://www.w3.org/2000/svg';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const parseDay = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};
export const dayLabel = (iso) => {
  const d = parseDay(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

// Daily rows -> one row per day (up to 31 days), per week (up to ~4 months)
// or per calendar month, so a bar never gets thinner than a few pixels.
// `fields` are summed. Each bucket gets `label` (axis) and `title` (tooltip).
export function bucketDays(rows, fields) {
  const days = rows.length;
  const unit = days <= 31 ? 'day' : days <= 120 ? 'week' : 'month';
  const out = [];
  rows.forEach((row, i) => {
    const d = parseDay(row.day);
    const key = unit === 'day' ? row.day : unit === 'week' ? Math.floor(i / 7) : `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    let b = out.at(-1);
    if (!b || b.key !== key) {
      b = { key, first: row.day, last: row.day };
      for (const f of fields) b[f] = 0;
      out.push(b);
    }
    b.last = row.day;
    for (const f of fields) b[f] += Number(row[f]) || 0;
  });
  for (const b of out) {
    const d = parseDay(b.first);
    if (unit === 'day') {
      b.label = dayLabel(b.first);
      b.title = b.label;
    } else if (unit === 'week') {
      b.label = dayLabel(b.first);
      b.title = b.first === b.last ? dayLabel(b.first) : `${dayLabel(b.first)} – ${dayLabel(b.last)}`;
    } else {
      b.label = MONTHS[d.getUTCMonth()];
      b.title = `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    }
  }
  return { unit, buckets: out };
}

// Round axis ticks: 0, step, 2*step, ... with the top tick >= max.
export function niceTicks(max, count = 4, { integer = false } = {}) {
  if (!(max > 0)) return [0, 1];
  const raw = integer ? Math.max(1, max / count) : max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const ticks = [];
  for (let v = 0; v < max + step / 2; v += step) ticks.push(Number(v.toPrecision(12)));
  if (ticks.at(-1) < max) ticks.push(Number((ticks.at(-1) + step).toPrecision(12)));
  return ticks;
}

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

// A column with a 4px rounded top and a square base.
function columnPath(x, y, w, h) {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}V${y + h}Z`;
}

// points: [{ label, title, value }]. format: value -> text. axisFormat: compact ticks.
export function renderColumnChart(host, { points, format, axisFormat = format, name, integer = false, emptyText = 'Nothing in this range yet.' }) {
  host.replaceChildren();
  const total = points.reduce((s, p) => s + p.value, 0);
  if (!points.length || total === 0) {
    host.append(Object.assign(document.createElement('p'), { className: 'empty-chart', textContent: emptyText }));
    host.append(tableView(points, format, name));
    return;
  }

  const width = Math.max(260, host.clientWidth || 520);
  const plotH = 170;
  const axisH = 22;
  const ticks = niceTicks(Math.max(...points.map((p) => p.value)), 4, { integer });
  const top = ticks.at(-1);
  const labelW = Math.max(...ticks.map((t) => axisFormat(t).length)) * 6.6 + 10;
  const left = Math.ceil(labelW);
  const plotW = width - left;
  const band = plotW / points.length;
  const barW = Math.max(2, Math.min(24, band - 2));
  const y = (v) => plotH - (v / top) * plotH;

  const root = svg('svg', { viewBox: `0 0 ${width} ${plotH + axisH}`, height: plotH + axisH, tabindex: 0, role: 'img', 'aria-label': `${name}. Use the left and right arrow keys to read each value, or open the table below.` });
  const grid = svg('g', { class: 'grid' });
  const axis = svg('g', { class: 'axis' });
  for (const t of ticks) {
    const ty = Math.round(y(t)) + 0.5;
    grid.append(svg('line', { x1: left, x2: width, y1: ty, y2: ty }));
    const label = svg('text', { x: left - 8, y: ty + 4, 'text-anchor': 'end' });
    label.textContent = axisFormat(t);
    axis.append(label);
  }
  // Label a few dates only: first, last and evenly spaced ones that fit.
  const every = Math.max(1, Math.ceil(points.length / Math.max(2, Math.floor(plotW / 64))));
  const labelled = [];
  for (let i = 0; i < points.length; i += every) labelled.push(i);
  if (points.length - 1 - labelled.at(-1) >= Math.ceil(every * 0.75)) labelled.push(points.length - 1);
  for (const i of labelled) {
    const t = svg('text', { x: left + band * i + band / 2, y: plotH + 16, 'text-anchor': 'middle' });
    t.textContent = points[i].label;
    axis.append(t);
  }

  const bars = svg('g');
  const hits = svg('g');
  const barNodes = points.map((p, i) => {
    const x = left + band * i + (band - barW) / 2;
    const h = plotH - y(p.value);
    const bar = svg('path', { class: 'bar', d: h > 0 ? columnPath(x, y(p.value), barW, h) : '' });
    bars.append(bar);
    const hit = svg('rect', { class: 'hit', x: left + band * i, y: 0, width: band, height: plotH });
    hit.addEventListener('pointerenter', () => show(i));
    hit.addEventListener('pointerleave', hide);
    hits.append(hit);
    return bar;
  });
  root.append(grid, bars, axis, hits);

  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.hidden = true;
  const tipValue = document.createElement('b');
  const tipLabel = document.createElement('span');
  tip.append(tipValue, tipLabel);

  let active = -1;
  function show(i) {
    if (active >= 0) barNodes[active].classList.remove('on');
    active = i;
    const p = points[i];
    barNodes[i].classList.add('on');
    tipValue.textContent = format(p.value);
    tipLabel.textContent = p.title;
    tip.hidden = false;
    const scale = (host.clientWidth || width) / width;
    const x = (left + band * i + band / 2) * scale;
    tip.style.left = `${Math.min(Math.max(x, 60), (host.clientWidth || width) - 60)}px`;
    tip.style.top = `${Math.max(0, y(p.value) - 8)}px`;
  }
  function hide() {
    if (active >= 0) barNodes[active].classList.remove('on');
    tip.hidden = true;
  }
  root.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = active < 0 ? points.length - 1 : active + (e.key === 'ArrowRight' ? 1 : -1);
      show(Math.min(points.length - 1, Math.max(0, next)));
    } else if (e.key === 'Escape') hide();
  });
  root.addEventListener('focus', () => show(active < 0 ? points.length - 1 : active));
  root.addEventListener('blur', hide);
  root.addEventListener('pointerleave', hide);

  host.append(root, tip, tableView(points, format, name));
}

function tableView(points, format, name) {
  const details = document.createElement('details');
  details.className = 'table-view';
  const summary = document.createElement('summary');
  summary.textContent = 'Show as a table';
  const table = document.createElement('table');
  const cap = document.createElement('caption');
  cap.className = 'visually-hidden';
  cap.textContent = name;
  const head = table.createTHead().insertRow();
  for (const [text, cls] of [['Period', ''], ['Value', 'num']]) {
    const th = document.createElement('th');
    th.textContent = text;
    if (cls) th.className = cls;
    head.append(th);
  }
  const body = table.createTBody();
  for (const p of points) {
    const row = body.insertRow();
    row.insertCell().textContent = p.title;
    const v = row.insertCell();
    v.className = 'num';
    v.textContent = format(p.value);
  }
  table.prepend(cap);
  details.append(summary, table);
  return details;
}
