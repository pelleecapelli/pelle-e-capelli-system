-- =====================================================================
-- Pelle E Capelli — Stage C: commission, dashboards data, tip payouts, daily close
-- Run once in Supabase → SQL Editor, after schema.sql and stage_b.sql. Safe to run again.
-- =====================================================================

-- ---------- configuration (effective-from dates; edited in Setup, Stage D) ----------
create table if not exists public.commission_rules (
  id             uuid primary key default gen_random_uuid(),
  technician_id  uuid references public.technicians(id) on delete cascade,   -- null = default for everyone
  effective_from date not null default date '2026-01-01',
  daily_quota    numeric(10,2) not null default 0 check (daily_quota >= 0),
  rate           numeric(6,4)  not null default 0 check (rate >= 0 and rate <= 1)
);
create table if not exists public.salon_targets (
  id             uuid primary key default gen_random_uuid(),
  effective_from date not null default date '2026-01-01',
  daily_target   numeric(10,2) not null default 0 check (daily_target >= 0),
  reception_pct  numeric(6,4)  not null default 0.01 check (reception_pct >= 0 and reception_pct <= 1)
);
alter table public.settings add column if not exists commission_after_discount boolean not null default false;

-- sample values (change them in Setup later): a default rate of 10%, each technician's existing daily quota, salon target AED 3,000/day → 1% each for reception on shift
insert into public.commission_rules (technician_id, effective_from, daily_quota, rate)
  select t.id, date '2026-01-01', t.daily_quota, 0.10 from public.technicians t
   where not exists (select 1 from public.commission_rules);
insert into public.salon_targets (effective_from, daily_target, reception_pct)
  select date '2026-01-01', 3000, 0.01 where not exists (select 1 from public.salon_targets);

-- ---------- tips payouts and daily closes ----------
create table if not exists public.tip_payouts (
  id            uuid primary key default gen_random_uuid(),
  technician_id uuid not null references public.technicians(id),
  amount        numeric(10,2) not null check (amount > 0),
  note          text,
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  signed_by     uuid,
  signed_at     timestamptz
);
alter table public.booking_tips add column if not exists payout_id uuid references public.tip_payouts(id);

create table if not exists public.daily_closes (
  day        date primary key,
  snapshot   jsonb not null,
  note       text,
  closed_by  uuid default auth.uid(),
  closed_at  timestamptz not null default now()
);

-- ---------- helpers ----------
create or replace function public._require_staff() returns text
language plpgsql stable security definer set search_path = public as $$
declare r text := public.current_role_name();
begin
  if r is null then raise exception 'Not allowed' using errcode = '42501'; end if;
  return r;
end $$;

-- Revenue per technician per completion day: line prices before VAT, completed job cards only.
-- Refunded share is removed; the approved discount is removed only if settings.commission_after_discount.
create or replace function public._tech_revenue(p_from date, p_to date)
returns table (day date, technician_id uuid, revenue numeric, jobs int)
language sql stable security definer set search_path = public as $$
  select (b.completed_at at time zone 'Asia/Dubai')::date as day, l.technician_id,
         round(sum(l.price * l.qty
                   * case when s.commission_after_discount and b.discount_status = 'approved' and t.subtotal > 0
                          then greatest(t.subtotal - least(b.discount_amount, t.subtotal), 0) / t.subtotal else 1 end
                   * case when b.refunded_amount > 0 and t.total > 0 then 1 - least(b.refunded_amount / t.total, 1) else 1 end), 2),
         count(distinct b.id)::int
    from bookings b
    join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
    cross join settings s
    cross join lateral public.booking_totals(b.id) t
   where b.status = 'Completed'
     and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
   group by 1, 2
$$;

-- ---------- commission per technician per day ----------
create or replace function public.commission_days(p_from date, p_to date)
returns table (day date, technician_id uuid, name text, revenue numeric, jobs int, quota numeric, rate numeric, quota_met boolean, commission numeric)
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); me uuid := public.current_tech_id();
begin
  if r = 'technician' and me is null then return; end if;
  return query
  select x.day, x.technician_id, t.name, x.revenue, x.jobs, ru.daily_quota, ru.rate,
         (ru.daily_quota > 0 and x.revenue >= ru.daily_quota) or (ru.daily_quota = 0 and x.revenue > 0),
         case when (ru.daily_quota = 0 and x.revenue > 0) or (ru.daily_quota > 0 and x.revenue >= ru.daily_quota)
              then round(x.revenue * ru.rate, 2) else 0 end   -- once the quota is reached the rate applies to the FULL day total
    from public._tech_revenue(p_from, p_to) x
    join technicians t on t.id = x.technician_id
    left join lateral (select c.daily_quota, c.rate from commission_rules c
                        where (c.technician_id = x.technician_id or c.technician_id is null) and c.effective_from <= x.day
                        order by (c.technician_id is not null) desc, c.effective_from desc limit 1) ru on true
   where r <> 'technician' or x.technician_id = me
   order by x.day, t.name;
end $$;

-- ---------- reception share of the salon daily target ----------
create or replace function public.reception_bonus_days(p_from date, p_to date)
returns table (day date, user_id uuid, full_name text, salon_revenue numeric, target numeric, pct numeric, bonus numeric)
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff();
begin
  if r not in ('reception','manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  return query
  with d as (select x.day, sum(x.revenue) as rev from public._tech_revenue(p_from, p_to) x group by x.day),
       tg as (select d.day, d.rev, (select st.daily_target from salon_targets st where st.effective_from <= d.day order by st.effective_from desc limit 1) as target,
                              (select st.reception_pct from salon_targets st where st.effective_from <= d.day order by st.effective_from desc limit 1) as pct from d)
  select tg.day, p.user_id, p.full_name, tg.rev, tg.target, tg.pct,
         case when tg.target > 0 and tg.rev >= tg.target then round(tg.rev * tg.pct, 2) else 0 end
    from tg
    join profiles p on p.role = 'reception' and p.active
     and extract(dow from tg.day)::int = any (p.working_days)
     and coalesce((select ro.working from roster_overrides ro where ro.profile_id = p.user_id and ro.work_date = tg.day limit 1), true)
   order by tg.day, p.full_name;
end $$;

-- ---------- one call for the dashboard charts (role aware) ----------
create or replace function public.dashboard_data(p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); me uuid := public.current_tech_id(); res jsonb;
begin
  if r = 'technician' and me is null then return '{}'::jsonb; end if;
  select jsonb_build_object(
    'days', coalesce((
      select jsonb_agg(jsonb_build_object('day', g.day::date, 'bookings', coalesce(bk.n, 0), 'revenue', coalesce(rv.rev, 0)) order by g.day)
        from generate_series(p_from, p_to, interval '1 day') as g(day)
        left join (select (b.start_at at time zone 'Asia/Dubai')::date as day, count(distinct b.id) as n
                     from bookings b where b.status not in ('Cancelled','No Show')
                      and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to
                      and (r <> 'technician' or exists (select 1 from booking_lines l where l.booking_id = b.id and l.technician_id = me and l.status = 'active'))
                    group by 1) bk on bk.day = g.day::date
        left join (select x.day, sum(x.revenue) as rev from public._tech_revenue(p_from, p_to) x where r <> 'technician' or x.technician_id = me group by 1) rv on rv.day = g.day::date), '[]'::jsonb),
    'by_tech', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('name', t.name, 'revenue', z.rev) order by z.rev desc)
        from (select x.technician_id, sum(x.revenue) as rev from public._tech_revenue(p_from, p_to) x group by 1) z join technicians t on t.id = z.technician_id), '[]'::jsonb) end,
    'by_service', coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'revenue', q.rev) order by q.rev desc)
        from (select l.name, round(sum(l.price * l.qty), 2) as rev
                from bookings b join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
                 and (r <> 'technician' or l.technician_id = me)
               group by l.name order by 2 desc limit 8) q), '[]'::jsonb),
    'payments', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('method', m.method, 'amount', m.amt) order by m.amt desc)
        from (select p.method, sum(p.amount) as amt from booking_payments p join bookings b on b.id = p.booking_id
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1) m), '[]'::jsonb) end
  ) into res;
  return res;
end $$;

-- ---------- tips ----------
create or replace function public.pay_out_tips(p_tech uuid, p_note text default null)
returns public.tip_payouts
language plpgsql security definer set search_path = public as $$
declare v_amt numeric; po tip_payouts;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select coalesce(sum(amount), 0) into v_amt from booking_tips where technician_id = p_tech and status = 'owed';
  if v_amt <= 0 then raise exception 'There are no tips owed to this technician'; end if;
  insert into tip_payouts (technician_id, amount, note) values (p_tech, v_amt, nullif(trim(p_note), '')) returning * into po;
  update booking_tips set status = 'paid', paid_at = now(), paid_by = auth.uid(), payout_id = po.id
   where technician_id = p_tech and status = 'owed';
  return po;
end $$;

-- the owner (or a manager who did not prepare the payout) signs it off
create or replace function public.signoff_payout(p_id uuid)
returns public.tip_payouts
language plpgsql security definer set search_path = public as $$
declare po tip_payouts; r text := public.current_role_name();
begin
  if r not in ('owner','manager') then raise exception 'Only the owner or a manager can sign off a payout' using errcode = '42501'; end if;
  select * into po from tip_payouts where id = p_id for update;
  if not found then raise exception 'Payout not found'; end if;
  if po.signed_at is not null then raise exception 'Already signed off'; end if;
  if po.created_by = auth.uid() then raise exception 'A payout must be signed off by someone other than the person who prepared it'; end if;
  update tip_payouts set signed_by = auth.uid(), signed_at = now() where id = p_id returning * into po;
  return po;
end $$;

-- ---------- daily close ----------
create or replace function public.day_summary(p_day date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public.current_role_name(); v_from timestamptz; v_to timestamptz; res jsonb;
begin
  if r not in ('reception','manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  v_from := p_day::timestamp at time zone 'Asia/Dubai'; v_to := (p_day + 1)::timestamp at time zone 'Asia/Dubai';
  select jsonb_build_object(
    'day', p_day,
    'unresolved', coalesce((
      select jsonb_agg(u) from (
        select jsonb_build_object('kind', 'status', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Still ' || b.status) as u
          from bookings b where b.start_at >= v_from and b.start_at < v_to and b.status in ('Confirmed','Arrived','In Progress','Service Done')
        union all
        select jsonb_build_object('kind', 'discount', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Discount waiting for approval')
          from bookings b where b.start_at >= v_from and b.start_at < v_to and b.discount_status = 'pending'
        union all
        select jsonb_build_object('kind', 'refund', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Refund waiting for approval')
          from booking_refunds rf join bookings b on b.id = rf.booking_id where rf.status = 'requested' and rf.requested_at >= v_from and rf.requested_at < v_to
        union all
        select jsonb_build_object('kind', 'extra', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Extra service not confirmed')
          from bookings b where b.start_at >= v_from and b.start_at < v_to and exists (select 1 from booking_lines l where l.booking_id = b.id and l.status = 'active' and not l.confirmed)
      ) q), '[]'::jsonb),
    'counts', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb) from (select status, count(*) n from bookings where start_at >= v_from and start_at < v_to group by status) c),
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object('ref', b.ref, 'customer', b.customer_name, 'location', b.location, 'completed_at', b.completed_at,
                       'subtotal', t.subtotal, 'discount', t.discount, 'vat', t.vat, 'total', t.total, 'invoice', b.external_invoice_no,
                       'tips', (select coalesce(jsonb_agg(jsonb_build_object('technician', te2.name, 'amount', k.amt) order by te2.name), '[]'::jsonb) from (select technician_id, sum(amount) amt from booking_tips where booking_id = b.id group by 1) k join technicians te2 on te2.id = k.technician_id),
                       'pay', (select coalesce(jsonb_agg(jsonb_build_object('method', x.method, 'amount', x.amt) order by x.method), '[]'::jsonb) from (select method, sum(amount) amt from booking_payments where booking_id = b.id group by 1) x),
                       'technicians', (select string_agg(distinct te.name, ', ') from booking_lines l join technicians te on te.id = l.technician_id where l.booking_id = b.id and l.status = 'active')) order by b.completed_at)
        from bookings b cross join lateral public.booking_totals(b.id) t
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('method', method, 'amount', amt)) from (
        select p.method, sum(p.amount) amt from booking_payments p join bookings b on b.id = p.booking_id
         where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to group by 1) m), '[]'::jsonb),
    'refunds', coalesce((select jsonb_agg(jsonb_build_object('method', method, 'amount', amt)) from (
        select rf.method, sum(rf.amount) amt from booking_refunds rf where rf.status = 'approved' and rf.decided_at >= v_from and rf.decided_at < v_to group by 1) m), '[]'::jsonb),
    'tips', coalesce((select jsonb_agg(jsonb_build_object('technician', te.name, 'method', k.method, 'amount', k.amt)) from (
        select technician_id, method, sum(amount) amt from booking_tips where created_at >= v_from and created_at < v_to group by 1, 2) k join technicians te on te.id = k.technician_id), '[]'::jsonb),
    'commission', coalesce((select jsonb_agg(jsonb_build_object('technician', c.name, 'revenue', c.revenue, 'quota', c.quota, 'rate', c.rate, 'met', c.quota_met, 'commission', c.commission))
                              from public.commission_days(p_day, p_day) c), '[]'::jsonb),
    'reception', coalesce((select jsonb_agg(jsonb_build_object('name', x.full_name, 'salon_revenue', x.salon_revenue, 'target', x.target, 'bonus', x.bonus))
                              from public.reception_bonus_days(p_day, p_day) x), '[]'::jsonb),
    'closed', (select jsonb_build_object('closed_at', c.closed_at, 'note', c.note) from daily_closes c where c.day = p_day)
  ) into res;
  return res;
end $$;

create or replace function public.close_day(p_day date, p_note text default null)
returns public.daily_closes
language plpgsql security definer set search_path = public as $$
declare s jsonb; c daily_closes;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_day > (now() at time zone 'Asia/Dubai')::date then raise exception 'A future day cannot be closed'; end if;
  if exists (select 1 from daily_closes where day = p_day) then raise exception 'This day is already closed'; end if;
  s := public.day_summary(p_day);
  if jsonb_array_length(s->'unresolved') > 0 then raise exception 'Resolve the % open item(s) first', jsonb_array_length(s->'unresolved'); end if;
  insert into daily_closes (day, snapshot, note) values (p_day, s - 'closed', nullif(trim(p_note), '')) returning * into c;
  return c;
end $$;

create or replace function public.reopen_day(p_day date)
returns void language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a closed day' using errcode = '42501'; end if;
  delete from daily_closes where day = p_day;
  if not found then raise exception 'That day is not closed'; end if;
end $$;

-- ---------- security ----------
alter table public.commission_rules enable row level security;
alter table public.salon_targets    enable row level security;
alter table public.tip_payouts      enable row level security;
alter table public.daily_closes     enable row level security;
drop policy if exists "staff read"  on public.commission_rules; create policy "staff read"  on public.commission_rules for select to authenticated using (public.current_role_name() in ('reception','manager','owner') or (public.current_role_name() = 'technician' and (technician_id = public.current_tech_id() or technician_id is null)));
drop policy if exists "manager write" on public.commission_rules; create policy "manager write" on public.commission_rules for all to authenticated using (public.current_role_name() = 'manager') with check (public.current_role_name() = 'manager');
drop policy if exists "staff read"  on public.salon_targets; create policy "staff read"  on public.salon_targets for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
drop policy if exists "manager write" on public.salon_targets; create policy "manager write" on public.salon_targets for all to authenticated using (public.current_role_name() = 'manager') with check (public.current_role_name() = 'manager');
drop policy if exists "staff read"  on public.tip_payouts; create policy "staff read"  on public.tip_payouts for select to authenticated using (public.current_role_name() in ('reception','manager','owner') or (public.current_role_name() = 'technician' and technician_id = public.current_tech_id()));
drop policy if exists "staff read"  on public.daily_closes; create policy "staff read"  on public.daily_closes for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));

grant select, insert, update, delete on public.commission_rules, public.salon_targets, public.tip_payouts, public.daily_closes to authenticated;
grant execute on function public.commission_days(date, date), public.reception_bonus_days(date, date), public.dashboard_data(date, date),
  public.pay_out_tips(uuid, text), public.signoff_payout(uuid), public.day_summary(date), public.close_day(date, text), public.reopen_day(date) to authenticated;
do $$ begin alter publication supabase_realtime add table public.tip_payouts; exception when others then null; end $$;
