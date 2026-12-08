// Pure helpers behind the admin charts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bucketDays, niceTicks, dayLabel } from '../src/admin/chart.js';

function days(from, n, value = 1) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i < n; i++) {
    out.push({ day: d.toISOString().slice(0, 10), v: value });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

test('ranges up to a month stay daily, up to four months go weekly, longer go monthly', () => {
  let r = bucketDays(days('2026-11-09', 30), ['v']);
  assert.equal(r.unit, 'day');
  assert.equal(r.buckets.length, 30);
  assert.equal(r.buckets[0].label, '9 Nov');

  r = bucketDays(days('2026-09-10', 90), ['v']);
  assert.equal(r.unit, 'week');
  assert.equal(r.buckets.length, 13);
  assert.deepEqual(r.buckets.map((b) => b.v), [7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 6]);
  assert.equal(r.buckets[0].title, '10 Sep – 16 Sep');

  r = bucketDays(days('2025-12-09', 365), ['v']);
  assert.equal(r.unit, 'month');
  assert.equal(r.buckets.length, 13); // part of Dec 2025 ... part of Dec 2026
  assert.equal(r.buckets[0].title, 'Dec 2025');
  assert.equal(r.buckets.at(-1).title, 'Dec 2026');
  assert.equal(r.buckets.reduce((s, b) => s + b.v, 0), 365);
});

test('axis ticks are round numbers that cover the maximum', () => {
  assert.deepEqual(niceTicks(0), [0, 1]);
  assert.deepEqual(niceTicks(7), [0, 2, 4, 6, 8]);
  assert.deepEqual(niceTicks(100), [0, 25, 50, 75, 100]);
  assert.deepEqual(niceTicks(99800), [0, 25000, 50000, 75000, 100000]);
  const t = niceTicks(0.37);
  assert.ok(t.at(-1) >= 0.37 && t.length <= 6);
  assert.equal(dayLabel('2026-12-08'), '8 Dec');
});

test('count axes use whole numbers', () => {
  assert.deepEqual(niceTicks(2, 4, { integer: true }), [0, 1, 2]);
  assert.deepEqual(niceTicks(7, 4, { integer: true }), [0, 2, 4, 6, 8]);
});
