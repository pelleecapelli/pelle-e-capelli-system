-- Patch 17: exceptions report, merge customers, backup, sign-in protection settings.
-- Run Patch 14 and 16 first. Safe to run more than once.
alter table public.settings
  add column if not exists idle_minutes_manager int not null default 30 check (idle_minutes_manager between 5 and 480),
  add column if not exists idle_minutes_staff   int not null default 60 check (idle_minutes_staff between 5 and 480),
  add column if not exists require_mfa          boolean not null default false;

create or replace function public.exceptions_report(p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare res jsonb;
begin
  if public.current_role_name() not in ('manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  with d as (select b.discount_amount as amt, coalesce(p.full_name, 'Unknown') as who from bookings b left join profiles p on p.user_id = b.discount_by
              where b.discount_status = 'approved' and (b.discount_decided_at at time zone 'Asia/Dubai')::date between p_from and p_to),
       r as (select rf.amount as amt, coalesce(p.full_name, 'Unknown') as who from booking_refunds rf left join profiles p on p.user_id = rf.requested_by
              where rf.status = 'approved' and (rf.decided_at at time zone 'Asia/Dubai')::date between p_from and p_to),
       pr as (select (l.price - l.list_price) * l.qty as amt from booking_lines l join bookings b on b.id = l.booking_id
               where b.status = 'Completed' and l.status = 'active' and l.confirmed and l.price > l.list_price and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to),
       ro as (select a.actor_name as who from audit_log a where a.action in ('reopened job card','reopened day') and (a.at at time zone 'Asia/Dubai')::date between p_from and p_to),
       cv as (select c.cash_diff as amt from daily_closes c where c.cash_diff <> 0 and c.day between p_from and p_to)
  select jsonb_build_object(
    'items', jsonb_build_array(
      jsonb_build_object('key','discounts','label','Discounts','count',(select count(*) from d),'amount',(select coalesce(sum(amt),0) from d)),
      jsonb_build_object('key','refunds','label','Refunds','count',(select count(*) from r),'amount',(select coalesce(sum(amt),0) from r)),
      jsonb_build_object('key','price','label','Price raised above base','count',(select count(*) from pr),'amount',(select coalesce(sum(amt),0) from pr)),
      jsonb_build_object('key','reopen','label','Days and job cards reopened','count',(select count(*) from ro),'amount',null),
      jsonb_build_object('key','cash','label','Cash variances','count',(select count(*) from cv),'amount',(select coalesce(sum(amt),0) from cv))),
    'by_person', coalesce((select jsonb_agg(jsonb_build_object('name', who, 'discounts', dn, 'discount_amount', da, 'refunds', rn, 'refund_amount', ra, 'reopens', pn) order by who)
        from (select w.who, (select count(*) from d where d.who = w.who) dn, (select coalesce(sum(amt),0) from d where d.who = w.who) da,
                     (select count(*) from r where r.who = w.who) rn, (select coalesce(sum(amt),0) from r where r.who = w.who) ra,
                     (select count(*) from ro where ro.who = w.who) pn
                from (select who from d union select who from r union select who from ro) w) z), '[]'::jsonb)) into res;
  return res;
end $$;

create or replace function public.merge_customers(p_keep uuid, p_remove uuid) returns int
language plpgsql security definer set search_path = public as $$
declare k customers; r customers; n int;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can merge customers' using errcode = '42501'; end if;
  if p_keep = p_remove then raise exception 'Choose two different customers'; end if;
  select * into k from customers where id = p_keep for update; select * into r from customers where id = p_remove for update;
  if k.id is null or r.id is null then raise exception 'Customer not found'; end if;
  update bookings set customer_id = k.id, customer_name = k.name where customer_id = r.id;
  get diagnostics n = row_count;
  update customers set notes = trim(both E'\n' from coalesce(notes || E'\n', '') || 'Also used: ' || r.phone || ' (' || r.name || ')'),
                       email = coalesce(email, r.email), birthday = coalesce(birthday, r.birthday), address = coalesce(address, r.address)
   where id = k.id;
  delete from customers where id = r.id;
  perform public._audit('customers', 'merged customers', jsonb_build_object('item', k.name, 'merged', r.name, 'removed_phone', r.phone, 'bookings_moved', n));
  return n;
end $$;

create or replace function public.note_backup() returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can download a backup' using errcode = '42501'; end if;
  perform public._audit('system', 'backup', jsonb_build_object('item', 'Full backup downloaded'));
end $$;

create or replace function public.last_backup() returns timestamptz
language plpgsql stable security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then return null; end if;
  return (select max(at) from audit_log where action = 'backup');
end $$;

grant execute on function public.exceptions_report(date, date), public.merge_customers(uuid, uuid), public.note_backup(), public.last_backup() to authenticated;
