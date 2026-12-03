-- 34_transaction_visibility.sql — per-transaction dashboard and budget switches.
--
-- A card transaction can belong in the donut but not against a category budget
-- (a gift bought for someone else still left the account), or the other way
-- round (rent is a budget line the user does not want filling the spending
-- donut). Direction cannot express that: `transfer` means "this moved between
-- my own pockets" and excludes the row from every total. These two flags are
-- independent, default on, and only the client's own edit RPC can change them.
--
-- The summary table gains the flags as dimensions rather than the RPCs filtering
-- rows on read. That keeps one derived table exact for both questions and lets
-- the aggregates stay a range scan; the alternative — two copies of every
-- bucket — would drift the moment one path forgot the flag.
--
-- The transaction list, review queue and CSV keep every row. Exclusion is a
-- totals decision, not a deletion.

alter table public.transactions
  add column include_in_dashboard boolean not null default true,
  add column include_in_budgets boolean not null default true;

comment on column public.transactions.include_in_dashboard is
  'False = keep the row but leave it out of the dashboard donut, money In, Insights and alerts.';
comment on column public.transactions.include_in_budgets is
  'False = keep the row but leave it out of per-category budget progress.';

-- ── Summary gains the two flags ──────────────────────────────────────────────
-- Existing buckets are all "included", matching the column defaults.
alter table public.transaction_month_summary
  add column include_in_dashboard boolean not null default true,
  add column include_in_budgets boolean not null default true;

alter table public.transaction_month_summary
  drop constraint transaction_month_summary_key;

alter table public.transaction_month_summary
  add constraint transaction_month_summary_key
  unique nulls not distinct
    (user_id, month, currency, category_id, merchant_normalized, direction,
     include_in_dashboard, include_in_budgets);

-- ── Apply one transaction to the derived tables ──────────────────────────────
-- Unchanged from migration 32 apart from carrying the two flags through the
-- bucket key, the upsert and the empty-bucket cleanup.
create or replace function public.tx_summary_apply(p_tx public.transactions, p_sign integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_month date;
  v_direction public.tx_direction;
begin
  if p_tx.parse_status <> 'parsed'
     or p_tx.amount is null
     or p_tx.occurred_at is null then
    return;
  end if;

  v_direction := coalesce(p_tx.direction, 'out');
  if v_direction = 'transfer' then
    return;
  end if;

  v_month := date_trunc('month', p_tx.occurred_at at time zone 'Asia/Brunei')::date;

  insert into public.transaction_month_summary as s
    (user_id, month, currency, category_id, merchant_normalized, direction,
     include_in_dashboard, include_in_budgets, total, tx_count)
  values
    (p_tx.user_id, v_month, p_tx.currency, p_tx.category_id, p_tx.merchant_normalized,
     v_direction, p_tx.include_in_dashboard, p_tx.include_in_budgets,
     p_sign * p_tx.amount, p_sign)
  on conflict (user_id, month, currency, category_id, merchant_normalized, direction,
               include_in_dashboard, include_in_budgets)
  do update set
    total = s.total + excluded.total,
    tx_count = s.tx_count + excluded.tx_count;

  if p_sign < 0 then
    delete from public.transaction_month_summary
    where user_id = p_tx.user_id
      and month = v_month
      and currency = p_tx.currency
      and category_id is not distinct from p_tx.category_id
      and merchant_normalized is not distinct from p_tx.merchant_normalized
      and direction = v_direction
      and include_in_dashboard = p_tx.include_in_dashboard
      and include_in_budgets = p_tx.include_in_budgets
      and tx_count <= 0;
  end if;
end;
$$;

-- ── Repair hatch ─────────────────────────────────────────────────────────────
create or replace function public.rebuild_transaction_summaries()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.transaction_month_summary;
  delete from public.transaction_counters;
  delete from public.transaction_facets_summary;

  insert into public.transaction_month_summary
    (user_id, month, currency, category_id, merchant_normalized, direction,
     include_in_dashboard, include_in_budgets, total, tx_count)
  select
    user_id,
    date_trunc('month', occurred_at at time zone 'Asia/Brunei')::date,
    currency,
    category_id,
    merchant_normalized,
    coalesce(direction, 'out'),
    include_in_dashboard,
    include_in_budgets,
    sum(amount),
    count(*)
  from public.transactions
  where parse_status = 'parsed'
    and amount is not null
    and occurred_at is not null
    and coalesce(direction, 'out') <> 'transfer'
  group by 1, 2, 3, 4, 5, 6, 7, 8;

  insert into public.transaction_counters (user_id, parsed_count, review_count)
  select
    user_id,
    count(*) filter (
      where parse_status = 'parsed' and amount is not null and occurred_at is not null
    ),
    count(*) filter (
      where parse_status = 'needs_review' or possible_duplicate_of is not null
    )
  from public.transactions
  group by user_id;

  insert into public.transaction_facets_summary (user_id, bank, card_last4, currency)
  select distinct user_id, bank, card_last4, currency
  from public.transactions;
end;
$$;

revoke execute on function public.rebuild_transaction_summaries() from public, anon, authenticated;

-- ── Legacy view ──────────────────────────────────────────────────────────────
-- No live consumer, but it must not keep counting a row the user hid.
create or replace view public.monthly_totals
with (security_invoker = true)
as
select
  user_id,
  month,
  currency::bpchar as currency,
  sum(case when direction = 'refund' then -total else total end) as total,
  sum(case when direction = 'out' then tx_count else 0 end) as tx_count
from public.transaction_month_summary
where direction in ('out', 'refund')
  and include_in_dashboard
group by user_id, month, currency;

-- ── Dashboard ────────────────────────────────────────────────────────────────
-- Same payload as migration 32, with two category arrays: the dashboard one
-- honours include_in_dashboard, the budget one honours include_in_budgets.
-- `period.total`, money in and the tx count stay on the dashboard flag, because
-- they answer the donut's question, not a budget's.
create or replace function public.dashboard_snapshot(
  p_year integer,
  p_month integer,
  p_currency text,
  p_convert boolean
)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
with bounds as (
  select
    make_date(p_year, case when p_month between 1 and 12 then p_month else 1 end, 1) as first_month,
    make_date(p_year, case when p_month between 1 and 12 then p_month else 12 end, 1) as last_month
),
scope as (
  select
    s.*,
    src.fx_month    as src_fx_month,
    src.rate_to_bnd as src_rate,
    pri.fx_month    as pri_fx_month,
    pri.rate_to_bnd as pri_rate
  from public.transaction_month_summary s
  cross join bounds b
  left join lateral public.bp_fx_asof(s.currency, s.month) src on true
  left join lateral public.bp_fx_asof(p_currency, s.month) pri on true
  where s.user_id = (select auth.uid())
    and s.month between b.first_month and b.last_month
),
valued as (
  select
    s.*,
    case
      when not p_convert then
        case when s.currency = p_currency then s.total end
      when s.src_rate is null or s.pri_rate is null then null
      else s.total * s.src_rate / s.pri_rate
    end as value,
    case
      when not p_convert then
        case when s.currency = p_currency then s.tx_count else 0 end
      when s.src_rate is null or s.pri_rate is null then 0
      else s.tx_count
    end as counted_tx,
    coalesce(
      p_convert
      and s.currency <> p_currency
      and s.src_fx_month is not null
      and s.src_fx_month < s.month,
      false
    ) as approximate
  from scope s
),
spend_valued as (
  select * from valued
  where direction in ('out', 'refund') and include_in_dashboard
),
budget_valued as (
  select * from valued
  where direction in ('out', 'refund') and include_in_budgets
),
income_valued as (
  select * from valued
  where direction = 'in' and include_in_dashboard
),
this_month_spend as (
  select * from spend_valued
  where month = date_trunc('month', now() at time zone 'Asia/Brunei')::date
),
this_month_budget as (
  select * from budget_valued
  where month = date_trunc('month', now() at time zone 'Asia/Brunei')::date
),
this_month_income as (
  select * from income_valued
  where month = date_trunc('month', now() at time zone 'Asia/Brunei')::date
),
period_category as (
  select
    category_id,
    sum(case when direction = 'refund' then -value else value end) as total
  from spend_valued
  where value is not null
  group by category_id
  having sum(case when direction = 'refund' then -value else value end) > 0
),
period_budget_category as (
  select
    category_id,
    sum(case when direction = 'refund' then -value else value end) as total
  from budget_valued
  where value is not null
  group by category_id
  having sum(case when direction = 'refund' then -value else value end) > 0
),
month_category as (
  select
    category_id,
    sum(case when direction = 'refund' then -value else value end) as total
  from this_month_spend
  where value is not null
  group by category_id
  having sum(case when direction = 'refund' then -value else value end) > 0
),
month_budget_category as (
  select
    category_id,
    sum(case when direction = 'refund' then -value else value end) as total
  from this_month_budget
  where value is not null
  group by category_id
  having sum(case when direction = 'refund' then -value else value end) > 0
),
unconverted as (
  select currency, sum(total) as total, sum(tx_count) as tx_count
  from valued
  where p_convert and value is null and include_in_dashboard
  group by currency
)
select jsonb_build_object(
  'period', jsonb_build_object(
    'total', coalesce((select sum(total) from period_category), 0),
    'tx_count', coalesce((select sum(counted_tx) from spend_valued), 0),
    'money_in', coalesce((select sum(value) from income_valued where value is not null), 0),
    'money_in_tx_count', coalesce((select sum(counted_tx) from income_valued), 0),
    'by_category', coalesce(
      (select jsonb_agg(jsonb_build_object('category_id', category_id, 'total', total) order by total desc)
       from period_category),
      '[]'::jsonb
    ),
    'by_category_budgets', coalesce(
      (select jsonb_agg(jsonb_build_object('category_id', category_id, 'total', total) order by total desc)
       from period_budget_category),
      '[]'::jsonb
    ),
    'currencies', coalesce(
      (select jsonb_agg(c order by c) from (select distinct currency as c from scope) d),
      '[]'::jsonb
    )
  ),
  'this_month', jsonb_build_object(
    'total', coalesce((select sum(total) from month_category), 0),
    'tx_count', coalesce((select sum(counted_tx) from this_month_spend), 0),
    'money_in', coalesce((select sum(value) from this_month_income where value is not null), 0),
    'money_in_tx_count', coalesce((select sum(counted_tx) from this_month_income), 0),
    'by_category', coalesce(
      (select jsonb_agg(jsonb_build_object('category_id', category_id, 'total', total) order by total desc)
       from month_category),
      '[]'::jsonb
    ),
    'by_category_budgets', coalesce(
      (select jsonb_agg(jsonb_build_object('category_id', category_id, 'total', total) order by total desc)
       from month_budget_category),
      '[]'::jsonb
    )
  ),
  'fx', jsonb_build_object(
    'enabled', p_convert,
    'primary_currency', p_currency,
    'converted_currencies', coalesce(
      (select jsonb_agg(c order by c) from (
         select distinct currency as c from valued
         where p_convert and value is not null and currency <> p_currency
       ) d),
      '[]'::jsonb
    ),
    'approximate', coalesce((select bool_or(approximate) from valued), false),
    'unconverted', coalesce(
      (select jsonb_agg(jsonb_build_object(
                'currency', currency, 'total', total, 'tx_count', tx_count) order by currency)
       from unconverted),
      '[]'::jsonb
    )
  )
);
$$;

-- ── Insights ─────────────────────────────────────────────────────────────────
-- Same rule as the donut: a row hidden from the dashboard is hidden here too.
create or replace function public.insights_year(
  p_year integer,
  p_currency text,
  p_convert boolean
)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
with scope as (
  select
    s.*,
    src.fx_month    as src_fx_month,
    src.rate_to_bnd as src_rate,
    pri.rate_to_bnd as pri_rate
  from public.transaction_month_summary s
  left join lateral public.bp_fx_asof(s.currency, s.month) src on true
  left join lateral public.bp_fx_asof(p_currency, s.month) pri on true
  where s.user_id = (select auth.uid())
    and s.month between make_date(p_year, 1, 1) and make_date(p_year, 12, 1)
    and s.include_in_dashboard
),
valued as (
  select
    s.*,
    case
      when not p_convert then
        case when s.currency = p_currency then s.total end
      when s.src_rate is null or s.pri_rate is null then null
      else s.total * s.src_rate / s.pri_rate
    end as value,
    case
      when not p_convert then
        case when s.currency = p_currency then s.tx_count else 0 end
      when s.src_rate is null or s.pri_rate is null then 0
      else s.tx_count
    end as counted_tx,
    coalesce(
      p_convert
      and s.currency <> p_currency
      and s.src_fx_month is not null
      and s.src_fx_month < s.month,
      false
    ) as approximate
  from scope s
),
spend_valued as (
  select * from valued where direction in ('out', 'refund')
),
income_valued as (
  select * from valued where direction = 'in'
),
month_keys as (
  select distinct month
  from valued
  where value is not null
    and direction in ('out', 'refund', 'in')
),
per_month as (
  select month, sum(case when direction = 'refund' then -value else value end) as total
  from spend_valued
  where value is not null
  group by month
),
per_month_category as (
  select month, jsonb_agg(jsonb_build_object('category_id', category_id, 'total', total) order by total desc) as by_category
  from (
    select month, category_id,
           sum(case when direction = 'refund' then -value else value end) as total
    from spend_valued
    where value is not null
    group by month, category_id
    having sum(case when direction = 'refund' then -value else value end) > 0
  ) g
  group by month
),
per_month_income as (
  select month, sum(value) as money_in
  from income_valued
  where value is not null
  group by month
),
category_totals as (
  select category_id, sum(case when direction = 'refund' then -value else value end) as total
  from spend_valued
  where value is not null
  group by category_id
  having sum(case when direction = 'refund' then -value else value end) > 0
),
merchant_totals as (
  select merchant_normalized, sum(value) as total
  from spend_valued
  where value is not null
    and direction = 'out'
    and merchant_normalized is not null
  group by merchant_normalized
  order by total desc, merchant_normalized
  limit 10
),
unconverted as (
  select currency, sum(total) as total, sum(tx_count) as tx_count
  from valued
  where p_convert and value is null
  group by currency
)
select jsonb_build_object(
  'months', coalesce(
    (select jsonb_agg(
       jsonb_build_object(
         'month', extract(month from k.month)::integer,
         'total', coalesce(m.total, 0),
         'money_in', coalesce(i.money_in, 0),
         'by_category', coalesce(c.by_category, '[]'::jsonb)
       ) order by k.month)
     from month_keys k
     left join per_month m using (month)
     left join per_month_income i using (month)
     left join per_month_category c using (month)),
    '[]'::jsonb
  ),
  'category_totals', coalesce(
    (select jsonb_agg(jsonb_build_object('category_id', category_id, 'total', total) order by total desc)
     from category_totals),
    '[]'::jsonb
  ),
  'merchant_totals', coalesce(
    (select jsonb_agg(jsonb_build_object('merchant_normalized', merchant_normalized, 'total', total)
                      order by total desc, merchant_normalized)
     from merchant_totals),
    '[]'::jsonb
  ),
  'tx_count', coalesce((select sum(counted_tx) from spend_valued), 0),
  'money_in', coalesce((select sum(value) from income_valued where value is not null), 0),
  'fx', jsonb_build_object(
    'enabled', p_convert,
    'primary_currency', p_currency,
    'converted_currencies', coalesce(
      (select jsonb_agg(c order by c) from (
         select distinct currency as c from valued
         where p_convert and value is not null and currency <> p_currency
       ) d),
      '[]'::jsonb
    ),
    'approximate', coalesce((select bool_or(approximate) from valued), false),
    'unconverted', coalesce(
      (select jsonb_agg(jsonb_build_object(
                'currency', currency, 'total', total, 'tx_count', tx_count) order by currency)
       from unconverted),
      '[]'::jsonb
    )
  )
);
$$;

-- ── Transaction edit RPC ─────────────────────────────────────────────────────
-- Both switches join the allowlist. They are booleans, so no value-level rule is
-- needed beyond the column's NOT NULL.
create or replace function public.update_transaction(p_id uuid, p_patch jsonb)
returns public.transactions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key text;
  v_row public.transactions;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'invalid patch: expected a JSON object';
  end if;

  for v_key in select jsonb_object_keys(p_patch) loop
    if v_key not in (
      'merchant', 'merchant_normalized', 'category_id', 'amount',
      'currency', 'occurred_at', 'card_last4', 'notes', 'bank',
      'parse_status', 'confidence', 'possible_duplicate_of', 'direction',
      'include_in_dashboard', 'include_in_budgets'
    ) then
      raise exception 'column "%" is not editable through this path', v_key;
    end if;
  end loop;

  if p_patch ? 'possible_duplicate_of'
     and p_patch -> 'possible_duplicate_of' <> 'null'::jsonb then
    raise exception 'possible_duplicate_of may only be cleared';
  end if;

  if p_patch ? 'confidence'
     and (p_patch ->> 'confidence')::numeric is not null
     and ((p_patch ->> 'confidence')::numeric < 0
          or (p_patch ->> 'confidence')::numeric > 1) then
    raise exception 'confidence must be between 0 and 1';
  end if;

  update public.transactions t
     set merchant = case when p_patch ? 'merchant'
                         then p_patch ->> 'merchant'
                         else t.merchant end,
         merchant_normalized = case when p_patch ? 'merchant_normalized'
                                    then p_patch ->> 'merchant_normalized'
                                    else t.merchant_normalized end,
         category_id = case when p_patch ? 'category_id'
                            then (p_patch ->> 'category_id')::uuid
                            else t.category_id end,
         amount = case when p_patch ? 'amount'
                       then (p_patch ->> 'amount')::numeric
                       else t.amount end,
         currency = case when p_patch ? 'currency'
                         then p_patch ->> 'currency'
                         else t.currency end,
         occurred_at = case when p_patch ? 'occurred_at'
                            then (p_patch ->> 'occurred_at')::timestamptz
                            else t.occurred_at end,
         card_last4 = case when p_patch ? 'card_last4'
                           then p_patch ->> 'card_last4'
                           else t.card_last4 end,
         notes = case when p_patch ? 'notes'
                      then p_patch ->> 'notes'
                      else t.notes end,
         bank = case when p_patch ? 'bank'
                     then (p_patch ->> 'bank')::public.bank_id
                     else t.bank end,
         parse_status = case when p_patch ? 'parse_status'
                             then (p_patch ->> 'parse_status')::public.parse_status
                             else t.parse_status end,
         confidence = case when p_patch ? 'confidence'
                           then (p_patch ->> 'confidence')::real
                           else t.confidence end,
         possible_duplicate_of = case when p_patch ? 'possible_duplicate_of'
                                      then null::uuid
                                      else t.possible_duplicate_of end,
         direction = case when p_patch ? 'direction'
                          then (p_patch ->> 'direction')::public.tx_direction
                          else t.direction end,
         include_in_dashboard = case when p_patch ? 'include_in_dashboard'
                                     then (p_patch ->> 'include_in_dashboard')::boolean
                                     else t.include_in_dashboard end,
         include_in_budgets = case when p_patch ? 'include_in_budgets'
                                   then (p_patch ->> 'include_in_budgets')::boolean
                                   else t.include_in_budgets end
   where t.id = p_id
     and t.user_id = auth.uid()
   returning * into v_row;

  if not found then
    raise exception 'transaction not found';
  end if;

  return v_row;
end;
$$;

revoke execute on function public.update_transaction(uuid, jsonb) from public, anon;
grant execute on function public.update_transaction(uuid, jsonb) to authenticated;
