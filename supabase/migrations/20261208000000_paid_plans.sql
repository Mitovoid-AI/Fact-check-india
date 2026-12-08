-- Fact Check Live: accounts, plans, monthly quotas, Razorpay payments and the
-- numbers behind the admin dashboard.
--
-- Who can do what:
-- - Users read their own rows (row-level security) and call my_account().
-- - Admins (profiles.is_admin) call admin_stats().
-- - Everything that writes goes through the Edge Functions, which use the
--   secret key and the fc_* / bill_* / rzp_* functions below.
--
-- Privacy: no transcript, claim text or video is stored. Usage is kept as
-- per-user daily counts (seconds, checks, cost, verdict tallies).
--
-- Months and days are counted in India time (Asia/Kolkata).

-- ---------------------------------------------------------------- tables

create table public.plans (
  id text primary key check (id ~ '^[a-z0-9_]+$'),
  name text not null,
  -- Display price. The amount actually charged is set on the Razorpay plan.
  price_paise integer not null default 0 check (price_paise >= 0),
  minutes_per_month integer not null check (minutes_per_month >= 0),
  -- Razorpay plan id (plan_...). Null for the free plan.
  razorpay_plan_id text unique,
  active boolean not null default true,
  sort integer not null default 0
);

-- The free plan must exist: every new account starts on it.
insert into public.plans (id, name, price_paise, minutes_per_month, sort)
values ('free', 'Free', 0, 15, 0);

create table public.app_config (
  key text primary key,
  value text not null
);

-- Used only to show AI costs (billed in US dollars) in rupees on the
-- dashboard. Update it when the rate moves.
insert into public.app_config (key, value) values ('usd_inr', '90');

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  plan_id text not null default 'free' references public.plans (id),
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.subscriptions (
  id text primary key, -- Razorpay subscription id (sub_...)
  user_id uuid not null references public.profiles (id) on delete cascade,
  plan_id text not null references public.plans (id),
  status text not null, -- created, authenticated, active, pending, halted, paused, cancelled, completed, expired
  short_url text, -- Razorpay page where the customer pays
  current_start timestamptz,
  current_end timestamptz,
  cancel_requested boolean not null default false,
  event_at timestamptz, -- time of the last webhook applied (webhooks can arrive out of order)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index subscriptions_user_idx on public.subscriptions (user_id);

create table public.payments (
  id text primary key, -- Razorpay payment id (pay_...)
  user_id uuid references public.profiles (id) on delete set null,
  subscription_id text references public.subscriptions (id) on delete set null,
  plan_id text,
  amount_paise integer not null,
  currency text not null,
  fee_paise integer not null default 0, -- Razorpay fee, including GST on the fee
  tax_paise integer not null default 0, -- the GST part of fee_paise
  method text,
  paid_at timestamptz not null
);
create index payments_paid_at_idx on public.payments (paid_at);

create table public.refunds (
  id text primary key, -- Razorpay refund id (rfnd_...)
  payment_id text,
  amount_paise integer not null,
  refunded_at timestamptz not null
);
create index refunds_refunded_at_idx on public.refunds (refunded_at);

create table public.webhook_events (
  id text primary key, -- x-razorpay-event-id
  event text not null,
  result text,
  received_at timestamptz not null default now()
);

-- One row per user per month: the counters quotas are checked against.
create table public.usage_periods (
  user_id uuid not null references public.profiles (id) on delete cascade,
  period date not null, -- first day of the month
  seconds_used integer not null default 0, -- video seconds checked (the plan's minutes)
  checks_used integer not null default 0, -- claims verified
  audio_seconds integer not null default 0, -- seconds of audio transcribed
  primary key (user_id, period)
);

-- One row per user per day: what the dashboard reports.
create table public.usage_daily (
  user_id uuid not null references public.profiles (id) on delete cascade,
  day date not null,
  seconds integer not null default 0,
  checks integer not null default 0,
  audio_seconds integer not null default 0,
  cost_usd numeric(14, 6) not null default 0,
  failures integer not null default 0,
  v_true integer not null default 0,
  v_mostly_true integer not null default 0,
  v_misleading integer not null default 0,
  v_false integer not null default 0,
  v_unverifiable integer not null default 0,
  primary key (user_id, day)
);
create index usage_daily_day_idx on public.usage_daily (day);

-- ---------------------------------------------------------------- new users

create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email)
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------- helpers

create function public.fc_period(p_at timestamptz default now())
returns date
language sql
stable
set search_path = ''
as $$
  select date_trunc('month', p_at at time zone 'Asia/Kolkata')::date;
$$;

create function public.fc_today(p_at timestamptz default now())
returns date
language sql
stable
set search_path = ''
as $$
  select (p_at at time zone 'Asia/Kolkata')::date;
$$;

-- Plan, usage this month and subscription, as the extension shows them.
create function public.fc_account(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'email', pr.email,
    'is_admin', pr.is_admin,
    'plan', jsonb_build_object('id', pl.id, 'name', pl.name, 'minutes', pl.minutes_per_month, 'price_paise', pl.price_paise),
    'period', public.fc_period(),
    'resets_on', (public.fc_period() + interval '1 month')::date,
    'seconds_used', coalesce(u.seconds_used, 0),
    'seconds_limit', pl.minutes_per_month * 60,
    'subscription', (
      select jsonb_build_object(
        'id', s.id, 'status', s.status, 'plan_id', s.plan_id, 'short_url', s.short_url,
        'current_end', s.current_end, 'cancel_requested', s.cancel_requested
      )
      from public.subscriptions s
      where s.user_id = pr.id
      order by
        case
          when s.status in ('authenticated', 'active', 'pending', 'halted', 'paused') then 0
          when s.status = 'created' then 1
          else 2
        end,
        s.updated_at desc
      limit 1
    )
  )
  from public.profiles pr
  join public.plans pl on pl.id = pr.plan_id
  left join public.usage_periods u on u.user_id = pr.id and u.period = public.fc_period()
  where pr.id = p_user;
$$;

-- The plan a user is on follows their subscriptions: the biggest plan among
-- the ones that are paid up (or being retried), otherwise free.
create function public.fc_sync_plan(p_user uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.profiles
  set plan_id = coalesce((
    select s.plan_id
    from public.subscriptions s
    join public.plans p on p.id = s.plan_id
    where s.user_id = p_user and s.status in ('authenticated', 'active', 'pending')
    order by p.minutes_per_month desc
    limit 1
  ), 'free')
  where id = p_user;
$$;

-- ---------------------------------------------------------------- metering

-- Reserve usage before a model call. Returns {ok, reason?, account}.
--   extract: p_amount = seconds of video in the window. Refused once the
--            month's minutes are used up (the window in progress may finish).
--   verify:  p_amount = claims. Capped at 6 per minute checked + 10, so the
--            checking step can't be used without checking video.
--   audio:   p_amount = seconds of audio. Refused when minutes are used up,
--            and capped at the seconds checked + 3 minutes.
create function public.fc_consume(p_user uuid, p_kind text, p_amount integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period date := public.fc_period();
  v_limit integer;
  v_plan text;
  u public.usage_periods;
begin
  if p_kind not in ('extract', 'verify', 'audio') or p_amount is null or p_amount < 0 then
    raise exception 'fc_consume: bad arguments';
  end if;

  select pl.minutes_per_month * 60, pl.name into v_limit, v_plan
  from public.profiles pr join public.plans pl on pl.id = pr.plan_id
  where pr.id = p_user;
  if v_limit is null then
    return jsonb_build_object('ok', false, 'reason', 'no_account');
  end if;

  insert into public.usage_periods (user_id, period) values (p_user, v_period)
  on conflict do nothing;
  select * into u from public.usage_periods
  where user_id = p_user and period = v_period
  for update;

  if p_kind in ('extract', 'audio') and u.seconds_used >= v_limit then
    return jsonb_build_object('ok', false, 'reason', 'quota', 'account', public.fc_account(p_user));
  end if;
  if p_kind = 'verify' and u.checks_used + p_amount > 6 * ceil(u.seconds_used / 60.0) + 10 then
    return jsonb_build_object('ok', false, 'reason', 'limit', 'account', public.fc_account(p_user));
  end if;
  if p_kind = 'audio' and u.audio_seconds + p_amount > u.seconds_used + 180 then
    return jsonb_build_object('ok', false, 'reason', 'limit', 'account', public.fc_account(p_user));
  end if;

  update public.usage_periods set
    seconds_used = seconds_used + case when p_kind = 'extract' then p_amount else 0 end,
    checks_used = checks_used + case when p_kind = 'verify' then p_amount else 0 end,
    audio_seconds = audio_seconds + case when p_kind = 'audio' then p_amount else 0 end
  where user_id = p_user and period = v_period;

  return jsonb_build_object('ok', true, 'account', public.fc_account(p_user));
end;
$$;

-- Give back a reservation when the model call failed.
create function public.fc_refund(p_user uuid, p_kind text, p_amount integer)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.usage_periods set
    seconds_used = greatest(0, seconds_used - case when p_kind = 'extract' then p_amount else 0 end),
    checks_used = greatest(0, checks_used - case when p_kind = 'verify' then p_amount else 0 end),
    audio_seconds = greatest(0, audio_seconds - case when p_kind = 'audio' then p_amount else 0 end)
  where user_id = p_user and period = public.fc_period();
$$;

-- Add a finished (or failed) call to the daily analytics.
create function public.fc_record(
  p_user uuid,
  p_kind text,
  p_amount integer,
  p_cost numeric,
  p_verdict text default null,
  p_failed boolean default false
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.usage_daily as d (
    user_id, day, seconds, checks, audio_seconds, cost_usd, failures,
    v_true, v_mostly_true, v_misleading, v_false, v_unverifiable
  )
  values (
    p_user, public.fc_today(),
    case when p_kind = 'extract' then p_amount else 0 end,
    case when p_kind = 'verify' then p_amount else 0 end,
    case when p_kind = 'audio' then p_amount else 0 end,
    coalesce(p_cost, 0),
    case when p_failed then 1 else 0 end,
    coalesce((p_verdict = 'true')::int, 0),
    coalesce((p_verdict = 'mostly_true')::int, 0),
    coalesce((p_verdict = 'misleading')::int, 0),
    coalesce((p_verdict = 'false')::int, 0),
    coalesce((p_verdict = 'unverifiable')::int, 0)
  )
  on conflict (user_id, day) do update set
    seconds = d.seconds + excluded.seconds,
    checks = d.checks + excluded.checks,
    audio_seconds = d.audio_seconds + excluded.audio_seconds,
    cost_usd = d.cost_usd + excluded.cost_usd,
    failures = d.failures + excluded.failures,
    v_true = d.v_true + excluded.v_true,
    v_mostly_true = d.v_mostly_true + excluded.v_mostly_true,
    v_misleading = d.v_misleading + excluded.v_misleading,
    v_false = d.v_false + excluded.v_false,
    v_unverifiable = d.v_unverifiable + excluded.v_unverifiable;
$$;

-- ---------------------------------------------------------------- billing

-- What the billing function needs before creating or cancelling a
-- Razorpay subscription.
create function public.bill_state(p_user uuid, p_plan text default null)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'email', (select email from public.profiles where id = p_user),
    'plan', (
      select jsonb_build_object('id', id, 'razorpay_plan_id', razorpay_plan_id, 'active', active)
      from public.plans where id = p_plan
    ),
    'live', (
      select jsonb_build_object('id', id, 'status', status, 'plan_id', plan_id)
      from public.subscriptions
      where user_id = p_user and status in ('authenticated', 'active', 'pending', 'halted', 'paused')
      order by updated_at desc limit 1
    ),
    'created', (
      select jsonb_build_object('id', id, 'plan_id', plan_id, 'short_url', short_url)
      from public.subscriptions
      where user_id = p_user and status = 'created' and created_at > now() - interval '1 day'
      order by created_at desc limit 1
    )
  );
$$;

create function public.bill_save_subscription(
  p_user uuid,
  p_plan text,
  p_id text,
  p_status text,
  p_short_url text
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.subscriptions (id, user_id, plan_id, status, short_url)
  values (p_id, p_user, p_plan, coalesce(p_status, 'created'), p_short_url)
  on conflict (id) do update set short_url = excluded.short_url, updated_at = now();
$$;

-- After a cancel request was accepted by Razorpay. A cancel at the end of the
-- billing cycle keeps the subscription (and the plan) until the cycle ends;
-- the webhook then marks it cancelled.
create function public.bill_mark_cancelled(p_user uuid, p_id text, p_status text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.subscriptions
  set cancel_requested = true, status = coalesce(p_status, status), updated_at = now()
  where id = p_id and user_id = p_user;
  perform public.fc_sync_plan(p_user);
  return public.fc_account(p_user);
end;
$$;

-- Apply one Razorpay webhook event. Safe to call twice with the same event
-- id, and tolerant of events arriving out of order.
create function public.rzp_apply_event(p_event_id text, p_event jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_type text := coalesce(p_event ->> 'event', '');
  v_at timestamptz := to_timestamp(coalesce((p_event ->> 'created_at')::bigint, extract(epoch from now())::bigint));
  v_sub jsonb := p_event #> '{payload,subscription,entity}';
  v_pay jsonb := p_event #> '{payload,payment,entity}';
  v_ref jsonb := p_event #> '{payload,refund,entity}';
  v_row public.subscriptions;
  v_user uuid;
  v_plan text;
  v_status text;
  v_note text;
  v_result text := 'ignored';
begin
  if p_event_id is null or p_event_id = '' then
    raise exception 'rzp_apply_event: missing event id';
  end if;
  insert into public.webhook_events (id, event) values (p_event_id, v_type)
  on conflict (id) do nothing;
  if not found then
    return 'duplicate';
  end if;

  if v_sub is not null and v_sub ->> 'id' is not null then
    select * into v_row from public.subscriptions where id = v_sub ->> 'id' for update;
    v_note := v_sub #>> '{notes,user_id}';
    v_user := coalesce(
      v_row.user_id,
      case when v_note ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then v_note::uuid end
    );
    v_plan := coalesce(
      (select id from public.plans where razorpay_plan_id = v_sub ->> 'plan_id'),
      v_row.plan_id
    );

    if v_user is null or v_plan is null
       or not exists (select 1 from public.profiles where id = v_user) then
      v_result := 'unknown_subscription';
    else
      v_status := v_sub ->> 'status';
      if v_row.id is not null and (
        v_row.status in ('cancelled', 'completed', 'expired') -- a finished subscription stays finished
        or (v_row.event_at is not null and v_at < v_row.event_at) -- older than what we already applied
      ) then
        v_status := v_row.status;
      end if;

      insert into public.subscriptions as s (id, user_id, plan_id, status, current_start, current_end, event_at)
      values (
        v_sub ->> 'id', v_user, v_plan, coalesce(v_status, 'created'),
        to_timestamp(nullif(v_sub ->> 'current_start', '')::bigint),
        to_timestamp(nullif(v_sub ->> 'current_end', '')::bigint),
        v_at
      )
      on conflict (id) do update set
        status = excluded.status,
        plan_id = excluded.plan_id,
        current_start = coalesce(excluded.current_start, s.current_start),
        current_end = coalesce(excluded.current_end, s.current_end),
        event_at = greatest(s.event_at, excluded.event_at),
        updated_at = now();

      perform public.fc_sync_plan(v_user);
      v_result := 'subscription';

      if v_pay is not null and v_pay ->> 'id' is not null and v_pay ->> 'status' in ('captured', 'refunded') then
        insert into public.payments (id, user_id, subscription_id, plan_id, amount_paise, currency, fee_paise, tax_paise, method, paid_at)
        values (
          v_pay ->> 'id', v_user, v_sub ->> 'id', v_plan,
          (v_pay ->> 'amount')::integer,
          coalesce(v_pay ->> 'currency', 'INR'),
          coalesce((v_pay ->> 'fee')::integer, 0),
          coalesce((v_pay ->> 'tax')::integer, 0),
          v_pay ->> 'method',
          to_timestamp(coalesce((v_pay ->> 'created_at')::bigint, extract(epoch from v_at)::bigint))
        )
        on conflict (id) do nothing;
        v_result := 'payment';
      end if;
    end if;
  end if;

  if v_type = 'refund.processed' and v_ref is not null and v_ref ->> 'id' is not null then
    insert into public.refunds (id, payment_id, amount_paise, refunded_at)
    values (
      v_ref ->> 'id',
      v_ref ->> 'payment_id',
      (v_ref ->> 'amount')::integer,
      to_timestamp(coalesce((v_ref ->> 'created_at')::bigint, extract(epoch from v_at)::bigint))
    )
    on conflict (id) do nothing;
    v_result := 'refund';
  end if;

  update public.webhook_events set result = v_result where id = p_event_id;
  return v_result;
end;
$$;

-- ---------------------------------------------------------------- user API

-- Called by the extension with the user's own token.
create function public.my_account()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  return public.fc_account(v_user) || jsonb_build_object(
    'plans', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', id, 'name', name, 'price_paise', price_paise, 'minutes', minutes_per_month,
        'purchasable', razorpay_plan_id is not null
      ) order by sort, price_paise)
      from public.plans where active
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------- admin

-- Everything the admin dashboard shows for the days p_from..p_to (inclusive,
-- India time). Money is in paise. AI cost is converted with app_config.usd_inr.
create function public.admin_stats(p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_rate numeric;
  v_gross bigint;
  v_refunds bigint;
  v_fees bigint;
  v_cost numeric;
  v_users bigint;
  v_paying bigint;
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and is_admin) then
    raise exception 'admin only' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 400 then
    raise exception 'admin_stats: pick a range of at most 400 days';
  end if;

  select coalesce(nullif(value, '')::numeric, 0) into v_rate from public.app_config where key = 'usd_inr';
  v_rate := coalesce(v_rate, 0);

  select coalesce(sum(amount_paise), 0), coalesce(sum(fee_paise), 0) into v_gross, v_fees
  from public.payments
  where currency = 'INR' and public.fc_today(paid_at) between p_from and p_to;

  select coalesce(sum(amount_paise), 0) into v_refunds
  from public.refunds
  where public.fc_today(refunded_at) between p_from and p_to;

  select coalesce(sum(cost_usd), 0) into v_cost
  from public.usage_daily where day between p_from and p_to;

  select count(*) into v_users from public.profiles;
  select count(distinct user_id) into v_paying
  from public.subscriptions where status in ('authenticated', 'active', 'pending');

  return jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'usd_inr', v_rate,
    'revenue', jsonb_build_object(
      'gross_paise', v_gross,
      'refunds_paise', v_refunds,
      'fees_paise', v_fees,
      'net_paise', v_gross - v_refunds - v_fees,
      'payments', (select count(*) from public.payments where currency = 'INR' and public.fc_today(paid_at) between p_from and p_to),
      'mrr_paise', (
        select coalesce(sum(p.price_paise), 0)
        from public.subscriptions s join public.plans p on p.id = s.plan_id
        where s.status in ('authenticated', 'active', 'pending')
      ),
      'by_plan', coalesce((
        select jsonb_agg(jsonb_build_object('plan_id', x.plan_id, 'name', x.name, 'payments', x.n, 'gross_paise', x.gross) order by x.gross desc)
        from (
          select pay.plan_id, coalesce(pl.name, pay.plan_id) as name, count(*) as n, sum(pay.amount_paise) as gross
          from public.payments pay left join public.plans pl on pl.id = pay.plan_id
          where pay.currency = 'INR' and public.fc_today(pay.paid_at) between p_from and p_to
          group by pay.plan_id, pl.name
        ) x
      ), '[]'::jsonb),
      'daily', (
        select jsonb_agg(jsonb_build_object(
          'day', d.day,
          'gross_paise', coalesce((select sum(amount_paise) from public.payments where currency = 'INR' and public.fc_today(paid_at) = d.day), 0),
          'refunds_paise', coalesce((select sum(amount_paise) from public.refunds where public.fc_today(refunded_at) = d.day), 0)
        ) order by d.day)
        from (select generate_series(p_from, p_to, interval '1 day')::date as day) d
      )
    ),
    'subscriptions', jsonb_build_object(
      'active', v_paying,
      'started', (select count(*) from public.subscriptions where status <> 'created' and public.fc_today(created_at) between p_from and p_to),
      'churned', (
        select count(*) from public.subscriptions
        where status in ('cancelled', 'halted', 'completed', 'expired') and public.fc_today(updated_at) between p_from and p_to
      ),
      'by_status', coalesce((
        select jsonb_object_agg(status, n) from (select status, count(*) as n from public.subscriptions group by status) x
      ), '{}'::jsonb)
    ),
    'users', jsonb_build_object(
      'total', v_users,
      'new', (select count(*) from public.profiles where public.fc_today(created_at) between p_from and p_to),
      'paying', v_paying,
      'conversion', case when v_users > 0 then round(v_paying::numeric / v_users, 4) else 0 end,
      'active', (select count(distinct user_id) from public.usage_daily where day between p_from and p_to),
      'daily_signups', (
        select jsonb_agg(jsonb_build_object(
          'day', d.day,
          'count', (select count(*) from public.profiles where public.fc_today(created_at) = d.day)
        ) order by d.day)
        from (select generate_series(p_from, p_to, interval '1 day')::date as day) d
      )
    ),
    'usage', (
      select jsonb_build_object(
        'seconds', coalesce(sum(seconds), 0),
        'checks', coalesce(sum(checks), 0),
        'audio_seconds', coalesce(sum(audio_seconds), 0),
        'failures', coalesce(sum(failures), 0),
        'verdicts', jsonb_build_object(
          'true', coalesce(sum(v_true), 0),
          'mostly_true', coalesce(sum(v_mostly_true), 0),
          'misleading', coalesce(sum(v_misleading), 0),
          'false', coalesce(sum(v_false), 0),
          'unverifiable', coalesce(sum(v_unverifiable), 0)
        ),
        'daily', (
          select jsonb_agg(jsonb_build_object(
            'day', d.day,
            'seconds', coalesce((select sum(seconds) from public.usage_daily where day = d.day), 0),
            'checks', coalesce((select sum(checks) from public.usage_daily where day = d.day), 0),
            'cost_usd', coalesce((select sum(cost_usd) from public.usage_daily where day = d.day), 0)
          ) order by d.day)
          from (select generate_series(p_from, p_to, interval '1 day')::date as day) d
        )
      )
      from public.usage_daily where day between p_from and p_to
    ),
    'costs', jsonb_build_object(
      'ai_usd', round(v_cost, 4),
      'ai_paise', round(v_cost * v_rate * 100),
      'margin_paise', (v_gross - v_refunds - v_fees) - round(v_cost * v_rate * 100)
    ),
    'top_users', coalesce((
      select jsonb_agg(jsonb_build_object(
        'email', x.email, 'plan_id', x.plan_id, 'plan', x.plan, 'seconds', x.seconds, 'checks', x.checks, 'cost_usd', round(x.cost, 4)
      ) order by x.cost desc)
      from (
        select pr.email, pr.plan_id, pl.name as plan, sum(u.seconds) as seconds, sum(u.checks) as checks, sum(u.cost_usd) as cost
        from public.usage_daily u
        join public.profiles pr on pr.id = u.user_id
        join public.plans pl on pl.id = pr.plan_id
        where u.day between p_from and p_to
        group by pr.id, pr.email, pr.plan_id, pl.name
        order by sum(u.cost_usd) desc
        limit 10
      ) x
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------- access

alter table public.plans enable row level security;
alter table public.app_config enable row level security;
alter table public.profiles enable row level security;
alter table public.subscriptions enable row level security;
alter table public.payments enable row level security;
alter table public.refunds enable row level security;
alter table public.webhook_events enable row level security;
alter table public.usage_periods enable row level security;
alter table public.usage_daily enable row level security;

create policy "Active plans are public" on public.plans
  for select to anon, authenticated using (active);
create policy "Users read their own profile" on public.profiles
  for select to authenticated using (id = (select auth.uid()));
create policy "Users read their own subscriptions" on public.subscriptions
  for select to authenticated using (user_id = (select auth.uid()));
create policy "Users read their own payments" on public.payments
  for select to authenticated using (user_id = (select auth.uid()));
create policy "Users read their own monthly usage" on public.usage_periods
  for select to authenticated using (user_id = (select auth.uid()));
create policy "Users read their own daily usage" on public.usage_daily
  for select to authenticated using (user_id = (select auth.uid()));

-- New tables are not exposed to the API roles by default (Supabase cloud,
-- since 2026), so reads are granted explicitly; RLS above limits the rows.
grant select on public.plans to anon, authenticated;
grant select on public.profiles, public.subscriptions, public.payments, public.usage_periods, public.usage_daily to authenticated;

-- Functions run with the owner's rights, so only the right callers may use them.
revoke execute on function
  public.handle_new_user(),
  public.fc_account(uuid),
  public.fc_sync_plan(uuid),
  public.fc_consume(uuid, text, integer),
  public.fc_refund(uuid, text, integer),
  public.fc_record(uuid, text, integer, numeric, text, boolean),
  public.bill_state(uuid, text),
  public.bill_save_subscription(uuid, text, text, text, text),
  public.bill_mark_cancelled(uuid, text, text),
  public.rzp_apply_event(text, jsonb),
  public.my_account(),
  public.admin_stats(date, date)
from public, anon, authenticated;

grant execute on function
  public.fc_account(uuid),
  public.fc_consume(uuid, text, integer),
  public.fc_refund(uuid, text, integer),
  public.fc_record(uuid, text, integer, numeric, text, boolean),
  public.bill_state(uuid, text),
  public.bill_save_subscription(uuid, text, text, text, text),
  public.bill_mark_cancelled(uuid, text, text),
  public.rzp_apply_event(text, jsonb)
to service_role;

grant execute on function public.my_account(), public.admin_stats(date, date) to authenticated;
