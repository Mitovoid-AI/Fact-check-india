-- Prices outside India, and the paid plans.
--
-- Each plan has a rupee price (customers in India) and a US dollar price
-- (everyone else), and a Razorpay plan for each currency. The Razorpay plan
-- ids stay empty until the plans are created in Razorpay; until then the
-- extension shows the plans but can't sell them.
--
-- Prices: AI cost of about $0.03 (Rs 2.70) per minute of video, plus a 50%
-- margin in India and 150% abroad, plus Razorpay's fee (2.36% in India, 3.54%
-- for international cards), rounded up. See "Pricing" in AGENTS.md.

alter table public.plans
  add column price_usd_cents integer not null default 0 check (price_usd_cents >= 0),
  add column razorpay_plan_id_usd text unique,
  add column popular boolean not null default false;

alter table public.subscriptions
  add column currency text not null default 'INR' check (currency in ('INR', 'USD'));

insert into public.plans (id, name, price_paise, price_usd_cents, minutes_per_month, popular, sort) values
  ('starter', 'Starter', 49900, 949, 120, false, 1),
  ('pro', 'Pro', 149900, 2799, 360, true, 2),
  ('max', 'Max', 374900, 6999, 900, false, 3);

-- Billing takes the currency the customer chose (INR in India, USD elsewhere).
drop function public.bill_state(uuid, text);
create function public.bill_state(p_user uuid, p_plan text default null, p_currency text default 'INR')
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'email', (select email from public.profiles where id = p_user),
    'currency', case when p_currency = 'USD' then 'USD' else 'INR' end,
    'plan', (
      select jsonb_build_object(
        'id', id,
        'razorpay_plan_id', case when p_currency = 'USD' then razorpay_plan_id_usd else razorpay_plan_id end,
        'active', active
      )
      from public.plans where id = p_plan
    ),
    'live', (
      select jsonb_build_object('id', id, 'status', status, 'plan_id', plan_id)
      from public.subscriptions
      where user_id = p_user and status in ('authenticated', 'active', 'pending', 'halted', 'paused')
      order by updated_at desc limit 1
    ),
    -- An unpaid payment page from the last day: reused only for the same
    -- currency; any currency when cancelling (no plan given).
    'created', (
      select jsonb_build_object('id', id, 'plan_id', plan_id, 'short_url', short_url, 'currency', currency)
      from public.subscriptions
      where user_id = p_user and status = 'created' and created_at > now() - interval '1 day'
        and (p_plan is null or currency = case when p_currency = 'USD' then 'USD' else 'INR' end)
      order by created_at desc limit 1
    )
  );
$$;

drop function public.bill_save_subscription(uuid, text, text, text, text);
create function public.bill_save_subscription(
  p_user uuid,
  p_plan text,
  p_id text,
  p_status text,
  p_short_url text,
  p_currency text default 'INR'
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.subscriptions (id, user_id, plan_id, status, short_url, currency)
  values (p_id, p_user, p_plan, coalesce(p_status, 'created'), p_short_url, case when p_currency = 'USD' then 'USD' else 'INR' end)
  on conflict (id) do update set short_url = excluded.short_url, updated_at = now();
$$;

revoke execute on function
  public.bill_state(uuid, text, text),
  public.bill_save_subscription(uuid, text, text, text, text, text)
from public, anon, authenticated;
grant execute on function
  public.bill_state(uuid, text, text),
  public.bill_save_subscription(uuid, text, text, text, text, text)
to service_role;

-- The functions below keep their signatures (and grants); they now know
-- about the dollar prices and plans.

create or replace function public.fc_account(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'email', pr.email,
    'is_admin', pr.is_admin,
    'plan', jsonb_build_object('id', pl.id, 'name', pl.name, 'minutes', pl.minutes_per_month, 'price_paise', pl.price_paise, 'price_usd_cents', pl.price_usd_cents),
    'period', public.fc_period(),
    'resets_on', (public.fc_period() + interval '1 month')::date,
    'seconds_used', coalesce(u.seconds_used, 0),
    'seconds_limit', pl.minutes_per_month * 60,
    'subscription', (
      select jsonb_build_object(
        'id', s.id, 'status', s.status, 'plan_id', s.plan_id, 'short_url', s.short_url,
        'current_end', s.current_end, 'cancel_requested', s.cancel_requested, 'currency', s.currency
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

create or replace function public.rzp_apply_event(p_event_id text, p_event jsonb)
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
  v_currency text;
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
    -- Each plan has a rupee and a dollar Razorpay plan; either one maps to it.
    select id, case when razorpay_plan_id_usd = v_sub ->> 'plan_id' then 'USD' else 'INR' end
    into v_plan, v_currency
    from public.plans
    where razorpay_plan_id = v_sub ->> 'plan_id' or razorpay_plan_id_usd = v_sub ->> 'plan_id'
    limit 1;
    v_plan := coalesce(v_plan, v_row.plan_id);
    v_currency := coalesce(v_currency, v_row.currency, 'INR');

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

      insert into public.subscriptions as s (id, user_id, plan_id, status, current_start, current_end, event_at, currency)
      values (
        v_sub ->> 'id', v_user, v_plan, coalesce(v_status, 'created'),
        to_timestamp(nullif(v_sub ->> 'current_start', '')::bigint),
        to_timestamp(nullif(v_sub ->> 'current_end', '')::bigint),
        v_at,
        v_currency
      )
      on conflict (id) do update set
        status = excluded.status,
        plan_id = excluded.plan_id,
        currency = excluded.currency,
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
          -- A payment in dollars is stored at the rupee amount Razorpay settles
          -- (base_amount), so revenue adds up in one currency.
          case when coalesce(v_pay ->> 'currency', 'INR') <> 'INR' and v_pay ->> 'base_amount' is not null
            then (v_pay ->> 'base_amount')::integer else (v_pay ->> 'amount')::integer end,
          case when coalesce(v_pay ->> 'currency', 'INR') <> 'INR' and v_pay ->> 'base_amount' is not null
            then coalesce(v_pay ->> 'base_currency', 'INR') else coalesce(v_pay ->> 'currency', 'INR') end,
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

create or replace function public.my_account()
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
        'id', id, 'name', name, 'price_paise', price_paise, 'price_usd_cents', price_usd_cents,
        'minutes', minutes_per_month, 'popular', popular,
        'purchasable', razorpay_plan_id is not null, -- rupees (older extension versions read this)
        'purchasable_usd', razorpay_plan_id_usd is not null
      ) order by sort, price_paise)
      from public.plans where active
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.admin_stats(p_from date, p_to date)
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
        select coalesce(sum(case when s.currency = 'USD' then round(p.price_usd_cents * v_rate) else p.price_paise end), 0)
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
