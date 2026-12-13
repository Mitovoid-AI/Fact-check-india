// Runs the Supabase migrations on a real Postgres (PGlite, in-process) with a
// small stand-in for Supabase's auth schema and roles, then checks quotas,
// row-level security, webhook handling and the admin numbers.
// Needs the dev dependency: npm install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';

let PGlite = null;
try {
  ({ PGlite } = await import('@electric-sql/pglite'));
} catch {
  PGlite = null;
}
const skip = PGlite ? false : 'PGlite is not installed (run npm install)';

const MIGRATIONS = new URL('../supabase/migrations/', import.meta.url);

// What Supabase provides before migrations run: roles, auth.users and
// auth.uid(). Like Supabase cloud since 2026, new tables get no grants to
// the API roles, so the migration's own GRANTs are what is tested.
// LEGACY_GRANTS mimics older projects, where every new table was granted to
// all API roles: then only row-level security keeps users apart.
const SUPABASE_STUB = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema public, auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
`;
const LEGACY_GRANTS = `
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const C = '00000000-0000-4000-8000-00000000000c';

async function freshDb({ legacyGrants = false } = {}) {
  const db = new PGlite();
  await db.exec(SUPABASE_STUB);
  if (legacyGrants) await db.exec(LEGACY_GRANTS);
  for (const f of (await readdir(MIGRATIONS)).filter((n) => n.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(f, MIGRATIONS), 'utf8'));
  await db.query(`insert into auth.users (id, email) values ($1, 'a@example.com'), ($2, 'b@example.com'), ($3, 'admin@example.com')`, [A, B, C]);
  return db;
}

// Run one query as a role, like PostgREST does for a request.
async function as(db, role, user, sql, params = []) {
  await db.query(`select set_config('role', $1, false), set_config('request.jwt.claim.sub', $2, false)`, [role, user || '']);
  try {
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
  }
}
const service = (db, sql, params) => as(db, 'service_role', null, sql, params);
const one = async (p) => (await p)[0];

const unix = (iso) => Math.floor(Date.parse(iso) / 1000);
let eventSeq = 0;
function subEvent(type, { id = 'sub_1', status, plan = 'plan_PRO', at, notes = {}, payment } = {}) {
  const ev = {
    entity: 'event',
    event: type,
    created_at: unix(at),
    contains: payment ? ['subscription', 'payment'] : ['subscription'],
    payload: {
      subscription: { entity: { id, entity: 'subscription', plan_id: plan, status, current_start: unix(at), current_end: unix(at) + 30 * 86400, notes } },
    },
  };
  if (payment) ev.payload.payment = { entity: { entity: 'payment', status: 'captured', currency: 'INR', method: 'upi', created_at: unix(at), ...payment } };
  return { id: `evt_${++eventSeq}`, ev };
}
const apply = (db, { id, ev }) => service(db, 'select public.rzp_apply_event($1, $2::jsonb) as r', [id, JSON.stringify(ev)]).then((r) => r[0].r);

// The migrations add the paid plans without Razorpay plan ids; tests give
// Pro its ids (rupee and dollar) and a round price.
async function addProPlan(db) {
  await db.query(`update public.plans set razorpay_plan_id = 'plan_PRO', razorpay_plan_id_usd = 'plan_PRO_USD', price_paise = 49900, price_usd_cents = 999 where id = 'pro'`);
}

test('new accounts start on Free and users only see their own rows', { skip }, async () => {
  const db = await freshDb();
  const profiles = (await db.query('select id, plan_id from public.profiles order by email')).rows;
  assert.equal(profiles.length, 3);
  assert.ok(profiles.every((p) => p.plan_id === 'free'));

  await service(db, `select public.fc_consume($1, 'extract', 60)`, [A]);
  await service(db, `select public.fc_consume($1, 'extract', 30)`, [B]);

  const mine = await as(db, 'authenticated', A, 'select id from public.profiles');
  assert.deepEqual(mine.map((r) => r.id), [A]);
  const usage = await as(db, 'authenticated', A, 'select user_id, seconds_used from public.usage_periods');
  assert.deepEqual(usage, [{ user_id: A, seconds_used: 60 }]);
  await assert.rejects(as(db, 'authenticated', A, 'select * from public.app_config'), /permission denied/);
  await assert.rejects(as(db, 'authenticated', A, 'select * from public.webhook_events'), /permission denied/);
  await assert.rejects(as(db, 'anon', null, 'select * from public.profiles'), /permission denied/);
  assert.deepEqual((await as(db, 'anon', null, 'select id from public.plans order by sort')).map((r) => r.id), ['free', 'starter', 'pro', 'max']);

  const acct = (await one(as(db, 'authenticated', A, 'select public.my_account() as a'))).a;
  assert.equal(acct.plan.id, 'free');
  assert.equal(acct.seconds_used, 60);
  assert.equal(acct.seconds_limit, 15 * 60);
  assert.equal(acct.email, 'a@example.com');
  assert.deepEqual(acct.plans.map((p) => p.id), ['free', 'starter', 'pro', 'max']);
  const pro = acct.plans.find((p) => p.id === 'pro');
  assert.deepEqual([pro.price_paise, pro.price_usd_cents, pro.minutes, pro.popular], [149900, 2799, 360, true]);
  // No Razorpay plans yet: shown, not sold.
  assert.ok(acct.plans.every((p) => !p.purchasable && !p.purchasable_usd));

  // Users can't write, and can't call the metering or webhook functions.
  await assert.rejects(as(db, 'authenticated', A, `update public.profiles set is_admin = true where id = $1`, [A]), /permission denied/);
  assert.equal((await one(db.query('select is_admin from public.profiles where id = $1', [A]).then((x) => x.rows))).is_admin, false);
  await assert.rejects(as(db, 'authenticated', A, `select public.fc_consume($1, 'extract', 1)`, [A]), /permission denied/);
  await assert.rejects(as(db, 'authenticated', A, `select public.rzp_apply_event('x', '{}'::jsonb)`), /permission denied/);
  await assert.rejects(as(db, 'anon', null, 'select public.my_account()'), /permission denied/);
  await db.close();
});

test('on an older project with blanket grants, RLS and revokes still keep users apart', { skip }, async () => {
  const db = await freshDb({ legacyGrants: true });
  await service(db, `select public.fc_consume($1, 'extract', 60)`, [B]);
  assert.deepEqual((await as(db, 'authenticated', A, 'select id from public.profiles')).map((r) => r.id), [A]);
  assert.equal((await as(db, 'authenticated', A, 'select * from public.usage_periods')).length, 0);
  assert.equal((await as(db, 'authenticated', A, 'select * from public.webhook_events')).length, 0);
  await as(db, 'authenticated', A, `update public.profiles set is_admin = true where id = $1`, [A]);
  assert.equal((await one(db.query('select is_admin from public.profiles where id = $1', [A]).then((x) => x.rows))).is_admin, false);
  await assert.rejects(as(db, 'authenticated', A, `select public.fc_consume($1, 'extract', 1)`, [A]), /permission denied/);
  await assert.rejects(as(db, 'authenticated', A, `select public.admin_stats(current_date, current_date)`), /admin only/);
  await db.close();
});

test('quota: minutes run out, then checks and audio stay tied to minutes used', { skip }, async () => {
  const db = await freshDb();
  const consume = (user, kind, n) => service(db, 'select public.fc_consume($1, $2, $3) as r', [user, kind, n]).then((r) => r[0].r);

  let r = await consume(A, 'extract', 600);
  assert.equal(r.ok, true);
  assert.equal(r.account.seconds_used, 600);
  r = await consume(A, 'extract', 300); // reaches the 15-minute limit exactly
  assert.equal(r.ok, true);
  r = await consume(A, 'extract', 60);
  assert.deepEqual([r.ok, r.reason], [false, 'quota']);
  assert.equal(r.account.seconds_used, 900);

  // 900 s checked = 15 minutes: up to 6 * 15 + 10 = 100 claim checks.
  r = await consume(A, 'verify', 100);
  assert.equal(r.ok, true);
  r = await consume(A, 'verify', 1);
  assert.deepEqual([r.ok, r.reason], [false, 'limit']);
  // Out of minutes: no more audio either.
  r = await consume(A, 'audio', 15);
  assert.deepEqual([r.ok, r.reason], [false, 'quota']);

  // Audio can run at most 3 minutes ahead of the video checked.
  assert.equal((await consume(B, 'extract', 60)).ok, true);
  assert.equal((await consume(B, 'audio', 240)).ok, true);
  r = await consume(B, 'audio', 1);
  assert.deepEqual([r.ok, r.reason], [false, 'limit']);

  // A failed call gives its reservation back.
  await service(db, `select public.fc_refund($1, 'extract', 60)`, [B]);
  const u = await one(db.query('select seconds_used, audio_seconds from public.usage_periods where user_id = $1', [B]).then((x) => x.rows));
  assert.deepEqual(u, { seconds_used: 0, audio_seconds: 240 });
  await db.close();
});

test('webhooks: paying upgrades the plan, events apply once and in order', { skip }, async () => {
  const db = await freshDb();
  await addProPlan(db);
  await service(db, `select public.bill_save_subscription($1, 'pro', 'sub_1', 'created', 'https://rzp.io/rzp/abc')`, [A]);
  let state = (await one(service(db, `select public.bill_state($1, 'pro') as s`, [A]))).s;
  assert.equal(state.created.short_url, 'https://rzp.io/rzp/abc');
  assert.equal(state.plan.razorpay_plan_id, 'plan_PRO');
  assert.equal(state.live, null);

  assert.equal(await apply(db, subEvent('subscription.authenticated', { status: 'authenticated', at: '2026-12-01T10:00:00Z' })), 'subscription');
  const plan = async (u) => (await one(db.query('select plan_id from public.profiles where id = $1', [u]).then((x) => x.rows))).plan_id;
  assert.equal(await plan(A), 'pro');

  const charged = subEvent('subscription.charged', { status: 'active', at: '2026-12-01T10:00:05Z', payment: { id: 'pay_1', amount: 49900, fee: 1178, tax: 180 } });
  assert.equal(await apply(db, charged), 'payment');
  assert.equal(await apply(db, charged), 'duplicate');
  const pays = (await db.query('select id, user_id, amount_paise, fee_paise, plan_id from public.payments')).rows;
  assert.deepEqual(pays, [{ id: 'pay_1', user_id: A, amount_paise: 49900, fee_paise: 1178, plan_id: 'pro' }]);

  // An older event delivered late does not undo a newer state.
  assert.equal(await apply(db, subEvent('subscription.halted', { status: 'halted', at: '2026-12-03T00:00:00Z' })), 'subscription');
  assert.equal(await plan(A), 'free');
  await apply(db, subEvent('subscription.activated', { status: 'active', at: '2026-12-02T00:00:00Z' }));
  assert.equal(await plan(A), 'free');
  const sub = await one(db.query(`select status, current_end from public.subscriptions where id = 'sub_1'`).then((x) => x.rows));
  assert.equal(sub.status, 'halted');

  // A cancelled subscription stays cancelled.
  await apply(db, subEvent('subscription.cancelled', { status: 'cancelled', at: '2026-12-04T00:00:00Z' }));
  await apply(db, subEvent('subscription.activated', { status: 'active', at: '2026-12-05T00:00:00Z' }));
  assert.equal((await one(db.query(`select status from public.subscriptions where id = 'sub_1'`).then((x) => x.rows))).status, 'cancelled');
  assert.equal(await plan(A), 'free');

  // A subscription we did not create is ignored, unless its notes name a user.
  assert.equal(await apply(db, subEvent('subscription.activated', { id: 'sub_x', status: 'active', at: '2026-12-05T00:00:00Z' })), 'unknown_subscription');
  assert.equal(await apply(db, subEvent('subscription.activated', { id: 'sub_2', status: 'active', at: '2026-12-05T00:00:00Z', notes: { user_id: B } })), 'subscription');
  assert.equal(await plan(B), 'pro');

  // Refunds are recorded once.
  const refund = { id: 'evt_refund_1', ev: { event: 'refund.processed', created_at: unix('2026-12-06T00:00:00Z'), payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_1', amount: 49900, status: 'processed', created_at: unix('2026-12-06T00:00:00Z') } } } } };
  assert.equal(await apply(db, refund), 'refund');
  assert.equal(await apply(db, refund), 'duplicate');
  assert.equal((await db.query('select count(*)::int as n from public.refunds')).rows[0].n, 1);
  await db.close();
});

test('cancelling at the end of the cycle keeps the paid plan until Razorpay says it ended', { skip }, async () => {
  const db = await freshDb();
  await addProPlan(db);
  await service(db, `select public.bill_save_subscription($1, 'pro', 'sub_9', 'created', null)`, [A]);
  await apply(db, subEvent('subscription.activated', { id: 'sub_9', status: 'active', at: '2026-12-01T00:00:00Z' }));
  const acct = (await one(service(db, `select public.bill_mark_cancelled($1, 'sub_9', 'active') as a`, [A]))).a;
  assert.equal(acct.plan.id, 'pro');
  assert.equal(acct.subscription.cancel_requested, true);
  assert.equal(acct.subscription.status, 'active');
  await apply(db, subEvent('subscription.cancelled', { id: 'sub_9', status: 'cancelled', at: '2026-12-31T00:00:00Z' }));
  assert.equal((await one(db.query('select plan_id from public.profiles where id = $1', [A]).then((x) => x.rows))).plan_id, 'free');
  await db.close();
});

test('admin_stats refuses non-admins and adds the numbers up', { skip }, async () => {
  const db = await freshDb();
  await addProPlan(db);
  await db.query('update public.profiles set is_admin = true where id = $1', [C]);
  await service(db, `select public.bill_save_subscription($1, 'pro', 'sub_1', 'created', null)`, [A]);
  const now = new Date().toISOString();
  await apply(db, subEvent('subscription.charged', { status: 'active', at: now, payment: { id: 'pay_1', amount: 49900, fee: 1178, tax: 180 } }));
  await apply(db, { id: 'evt_p2', ev: subEvent('subscription.charged', { status: 'active', at: now, payment: { id: 'pay_2', amount: 49900, fee: 1178, tax: 180 } }).ev });
  await apply(db, { id: 'evt_r1', ev: { event: 'refund.processed', created_at: unix(now), payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_2', amount: 49900, created_at: unix(now) } } } } });

  const record = (u, kind, n, cost, verdict = null, failed = false) =>
    service(db, 'select public.fc_record($1, $2, $3, $4, $5, $6)', [u, kind, n, cost, verdict, failed]);
  await record(A, 'extract', 600, 0.5);
  await record(A, 'verify', 1, 0.02, 'false');
  await record(A, 'verify', 1, 0.0, 'true');
  await record(B, 'extract', 60, 0.05);
  await record(B, 'verify', 0, 0.01, null, true);

  const range = `select public.admin_stats(public.fc_today() - 6, public.fc_today()) as s`;
  await assert.rejects(as(db, 'authenticated', B, range), /admin only/);
  await assert.rejects(as(db, 'anon', null, range), /permission denied/);

  const s = (await one(as(db, 'authenticated', C, range))).s;
  assert.equal(s.revenue.gross_paise, 99800);
  assert.equal(s.revenue.refunds_paise, 49900);
  assert.equal(s.revenue.fees_paise, 2356);
  assert.equal(s.revenue.net_paise, 99800 - 49900 - 2356);
  assert.equal(s.revenue.mrr_paise, 49900);
  assert.equal(s.revenue.payments, 2);
  assert.deepEqual(s.revenue.by_plan.map((p) => [p.plan_id, p.payments, p.gross_paise]), [['pro', 2, 99800]]);
  assert.equal(s.revenue.daily.length, 7);
  assert.equal(s.revenue.daily.at(-1).gross_paise, 99800);
  assert.equal(s.users.total, 3);
  assert.equal(s.users.new, 3);
  assert.equal(s.users.paying, 1);
  assert.equal(Number(s.users.conversion), 0.3333);
  assert.equal(s.users.active, 2);
  assert.equal(s.usage.seconds, 660);
  assert.equal(s.usage.checks, 2);
  assert.equal(s.usage.failures, 1);
  assert.deepEqual(s.usage.verdicts, { true: 1, mostly_true: 0, misleading: 0, false: 1, unverifiable: 0 });
  assert.equal(Number(s.costs.ai_usd), 0.58);
  assert.equal(Number(s.costs.ai_paise), Math.round(0.58 * 90 * 100));
  assert.equal(Number(s.costs.margin_paise), 99800 - 49900 - 2356 - Math.round(0.58 * 90 * 100));
  assert.equal(s.top_users[0].email, 'a@example.com');
  assert.equal(s.subscriptions.active, 1);
  await db.close();
});

test('dollar plans: billing, webhooks and MRR use the currency the customer chose', { skip }, async () => {
  const db = await freshDb();
  await addProPlan(db);
  await db.query('update public.profiles set is_admin = true where id = $1', [C]);

  const usd = (await one(service(db, `select public.bill_state($1, 'pro', 'USD') as s`, [A]))).s;
  assert.equal(usd.plan.razorpay_plan_id, 'plan_PRO_USD');
  assert.equal(usd.currency, 'USD');
  const inr = (await one(service(db, `select public.bill_state($1, 'pro') as s`, [A]))).s;
  assert.equal(inr.plan.razorpay_plan_id, 'plan_PRO');

  // An unpaid dollar payment page is reused for dollars only, but can always be cancelled.
  await service(db, `select public.bill_save_subscription($1, 'pro', 'sub_usd', 'created', 'https://rzp.io/rzp/usd', 'USD')`, [A]);
  assert.equal((await one(service(db, `select public.bill_state($1, 'pro', 'USD') as s`, [A]))).s.created.id, 'sub_usd');
  assert.equal((await one(service(db, `select public.bill_state($1, 'pro', 'INR') as s`, [A]))).s.created, null);
  assert.equal((await one(service(db, `select public.bill_state($1, null) as s`, [A]))).s.created.id, 'sub_usd');

  // The webhook maps the dollar Razorpay plan to Pro, and a dollar payment is
  // stored at the rupee amount Razorpay settles.
  const now = new Date().toISOString();
  const ev = subEvent('subscription.charged', {
    id: 'sub_usd', plan: 'plan_PRO_USD', status: 'active', at: now,
    payment: { id: 'pay_usd', amount: 999, currency: 'USD', base_amount: 89910, base_currency: 'INR', fee: 3183, tax: 486 },
  });
  assert.equal(await apply(db, ev), 'payment');
  assert.equal((await one(db.query('select plan_id from public.profiles where id = $1', [A]).then((x) => x.rows))).plan_id, 'pro');
  assert.equal((await one(db.query(`select currency from public.subscriptions where id = 'sub_usd'`).then((x) => x.rows))).currency, 'USD');
  const pay = await one(db.query(`select amount_paise, currency from public.payments where id = 'pay_usd'`).then((x) => x.rows));
  assert.deepEqual(pay, { amount_paise: 89910, currency: 'INR' });
  const acct = (await one(as(db, 'authenticated', A, 'select public.my_account() as a'))).a;
  assert.equal(acct.subscription.currency, 'USD');
  assert.equal(acct.plan.price_usd_cents, 999);

  // A rupee subscriber next to the dollar one: MRR converts dollars at usd_inr (90).
  await apply(db, subEvent('subscription.activated', { id: 'sub_inr', status: 'active', at: now, notes: { user_id: B } }));
  const s = (await one(as(db, 'authenticated', C, `select public.admin_stats(public.fc_today() - 6, public.fc_today()) as s`))).s;
  assert.equal(s.revenue.mrr_paise, 49900 + 999 * 90);
  assert.equal(s.revenue.gross_paise, 89910);
  await db.close();
});
