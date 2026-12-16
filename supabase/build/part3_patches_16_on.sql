-- PART 3 of 3: patches 16 onwards. Run after part 2.

-- ===== patch_16_close_controls.sql =====
-- Patch 16: cash count when closing a day, reasons for reopening, everything written to the audit log.
-- Run Patch 14 first. Safe to run more than once.
alter table public.daily_closes
  add column if not exists cash_expected numeric(10,2),
  add column if not exists cash_counted  numeric(10,2),
  add column if not exists cash_diff     numeric(10,2),
  add column if not exists cash_reason   text;

drop function if exists public.close_day(date, text);
create or replace function public.close_day(p_day date, p_note text default null, p_counted numeric default null, p_cash_reason text default null)
returns public.daily_closes
language plpgsql security definer set search_path = public as $$
declare s jsonb; c daily_closes; v_exp numeric; v_diff numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_day > (now() at time zone 'Asia/Dubai')::date then raise exception 'A future day cannot be closed'; end if;
  if exists (select 1 from daily_closes where day = p_day) then raise exception 'This day is already closed'; end if;
  s := public.day_summary(p_day);
  if jsonb_array_length(s->'unresolved') > 0 then raise exception 'Resolve the % open item(s) first', jsonb_array_length(s->'unresolved'); end if;
  if p_counted is null or p_counted < 0 then raise exception 'Enter the cash counted in the drawer'; end if;
  v_exp := coalesce((select sum((x->>'amount')::numeric) from jsonb_array_elements(s->'payments') x where x->>'method' = 'Cash'), 0)
         - coalesce((select sum((x->>'amount')::numeric) from jsonb_array_elements(s->'refunds') x where x->>'method' = 'Cash'), 0);
  v_diff := round(p_counted - v_exp, 2);
  if v_diff <> 0 and coalesce(trim(p_cash_reason), '') = '' then raise exception 'The cash is % AED %. Give a reason', case when v_diff < 0 then 'short by' else 'over by' end, abs(v_diff); end if;
  insert into daily_closes (day, snapshot, note, cash_expected, cash_counted, cash_diff, cash_reason)
  values (p_day, s - 'closed', nullif(trim(p_note), ''), v_exp, p_counted, v_diff, nullif(trim(p_cash_reason), '')) returning * into c;
  perform public._audit('close', 'closed day', jsonb_build_object('item', p_day, 'cash_expected', v_exp, 'cash_counted', p_counted, 'difference', v_diff, 'reason', nullif(trim(p_cash_reason), '')));
  return c;
end $$;

drop function if exists public.reopen_day(date);
create or replace function public.reopen_day(p_day date, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a closed day' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for reopening the day'; end if;
  delete from daily_closes where day = p_day;
  if not found then raise exception 'That day is not closed'; end if;
  perform public._audit('close', 'reopened day', jsonb_build_object('item', p_day, 'reason', trim(p_reason)));
end $$;

create or replace function public.reopen_booking(p_booking uuid, p_reason text)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a job card' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for reopening'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.status <> 'Completed' then raise exception 'This job card is not completed'; end if;
  if exists (select 1 from daily_closes where day = (coalesce(b.completed_at, b.start_at) at time zone 'Asia/Dubai')::date) then
    raise exception 'This day is closed. Reopen the day first (Close the day -> Reopen), then reopen the job card';
  end if;
  if exists (select 1 from booking_tips where booking_id = p_booking and status = 'paid') then raise exception 'Tips for this job were already paid out'; end if;
  if exists (select 1 from booking_refunds where booking_id = p_booking and status = 'approved') then raise exception 'This job has an approved refund and cannot be reopened'; end if;
  delete from booking_tips where booking_id = p_booking;
  update bookings set status = 'Service Done', completed_at = null where id = p_booking returning * into b;
  perform public._event(p_booking, 'reopened', jsonb_build_object('reason', trim(p_reason)));
  perform public._audit('jobs', 'reopened job card', jsonb_build_object('item', b.ref, 'reason', trim(p_reason)));
  return b;
end $$;
grant execute on function public.close_day(date, text, numeric, text), public.reopen_day(date, text), public.reopen_booking(uuid, text) to authenticated;

-- ===== patch_17_reports_merge_backup.sql =====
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

-- ===== patch_18_audit_grant.sql =====
-- Patch 18: let the app read the audit log table directly (the backup needs this). Safe to run more than once.
-- Newer Supabase projects do not grant access to new tables automatically; the row-level policy from Patch 14 still limits reading to the manager and owner.
grant select on public.audit_log to authenticated;
grant all on public.audit_log to service_role;

-- ===== patch_19_merge_fixes.sql =====
-- Patch 19: customer merge fixes. Safe to run more than once.
--  1. a merge writes ONE audit line ("Merged customers") instead of three
--  2. a blacklist flag on the removed customer is copied to the kept one
--  3. the removed phone number stays on the kept customer, so searching it (and booking with it) finds the same person

-- 3. other numbers of a customer
create table if not exists public.customer_phones (
  phone_norm  text primary key,
  phone       text not null,
  customer_id uuid not null references public.customers(id) on delete cascade,
  created_at  timestamptz not null default now()
);
create index if not exists customer_phones_customer_idx on public.customer_phones (customer_id);
alter table public.customer_phones enable row level security;
drop policy if exists "front desk read" on public.customer_phones;
create policy "front desk read" on public.customer_phones for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
grant select on public.customer_phones to authenticated;
grant all on public.customer_phones to service_role;

-- a booking made with an old number lands on the kept customer instead of creating a duplicate:
-- the number is swapped for the kept customer's main number before the insert, so the existing "on conflict (phone_norm)" in create_booking picks the existing row
create or replace function public.customers_alias_redirect() returns trigger
language plpgsql security definer set search_path = public as $$
declare main text;
begin
  select c.phone_norm into main from customer_phones a join customers c on c.id = a.customer_id where a.phone_norm = new.phone_norm;
  if main is not null then new.phone_norm := main; end if;
  return new;
end $$;
drop trigger if exists a_customers_alias_redirect on public.customers;
create trigger a_customers_alias_redirect before insert on public.customers for each row execute function public.customers_alias_redirect();

-- 1. the audit trigger stays quiet while a merge is running (the merge writes its own line)
create or replace function public._audit_row() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb; k text; d jsonb := '{}'::jsonb; area text; label text; row_ jsonb;
begin
  if current_setting('app.merging', true) = '1' then return case when TG_OP = 'DELETE' then old else new end; end if;
  area := case TG_TABLE_NAME when 'customers' then 'customers' else 'setup' end;
  row_ := to_jsonb(case when TG_OP = 'DELETE' then old else new end);
  label := coalesce(row_->>'name', row_->>'salon_name', row_->>'code', row_->>'effective_from', TG_TABLE_NAME);
  if TG_OP = 'UPDATE' then
    o := to_jsonb(old); n := to_jsonb(new);
    for k in select jsonb_object_keys(n) loop
      if k in ('logo','created_at') then
        if o->k is distinct from n->k and k = 'logo' then d := d || jsonb_build_object('logo', jsonb_build_array('', 'changed')); end if;
      elsif o->k is distinct from n->k then
        d := d || jsonb_build_object(k, jsonb_build_array(left(coalesce(o->>k, ''), 80), left(coalesce(n->>k, ''), 80)));
      end if;
    end loop;
    if d = '{}'::jsonb then return new; end if;
  end if;
  perform public._audit(area, lower(TG_OP) || ' ' || TG_TABLE_NAME, jsonb_build_object('item', label, 'changes', d));
  return case when TG_OP = 'DELETE' then old else new end;
end $$;

create or replace function public.merge_customers(p_keep uuid, p_remove uuid) returns int
language plpgsql security definer set search_path = public as $$
declare k customers; r customers; n int; flagged boolean := false;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can merge customers' using errcode = '42501'; end if;
  if p_keep = p_remove then raise exception 'Choose two different customers'; end if;
  select * into k from customers where id = p_keep for update; select * into r from customers where id = p_remove for update;
  if k.id is null or r.id is null then raise exception 'Customer not found'; end if;
  perform set_config('app.merging', '1', true);          -- this transaction only
  update bookings set customer_id = k.id, customer_name = k.name where customer_id = r.id;
  get diagnostics n = row_count;
  update customers set notes = trim(both E'\n' from coalesce(notes || E'\n', '') || 'Also used: ' || r.phone || ' (' || r.name || ')'),
                       email = coalesce(email, r.email), birthday = coalesce(birthday, r.birthday), address = coalesce(address, r.address)
   where id = k.id;
  if r.blacklisted and not k.blacklisted then            -- the flag must not disappear with the duplicate
    update customers set blacklisted = true, blacklist_reason = coalesce(nullif(trim(r.blacklist_reason), ''), 'Blacklisted (merged from ' || r.name || ')') where id = k.id;
    flagged := true;
  end if;
  update customer_phones set customer_id = k.id where customer_id = r.id;   -- numbers the removed customer already carried
  insert into customer_phones (phone_norm, phone, customer_id) values (r.phone_norm, r.phone, k.id) on conflict (phone_norm) do update set customer_id = k.id;
  delete from customers where id = r.id;
  perform public._audit('customers', 'merged customers', jsonb_build_object('item', k.name, 'merged', r.name, 'removed_phone', r.phone, 'bookings_moved', n)
                        || case when flagged then jsonb_build_object('blacklist', 'copied') else '{}'::jsonb end);
  return n;
end $$;
grant execute on function public.merge_customers(uuid, uuid) to authenticated;

-- ===== patch_20_extras_rules.sql =====
-- Patch 20: who may change services, and when. Safe to run more than once.
--  * Confirmed or Arrived (technician has not started): reception or the manager changes the booking (Edit booking).
--    On Arrived, the change is recorded on the booking and marked on the service lines so the technician sees it before pressing Start.
--  * In Progress or Service Done: only the TECHNICIAN adds extra services, and reception or the manager confirms or rejects them
--    (a rejection needs a reason). The manager can also add an extra, but only with a reason (recorded in the Audit log).
--    Reception can no longer add extras. The old "technicians' extras count at once" setting no longer applies.

alter table public.booking_lines add column if not exists added_at_arrival boolean not null default false;
alter table public.bookings      add column if not exists arrival_change   jsonb;

-- ---------------------------------------------------------------------
-- Edit booking: also while the customer has Arrived (before the technician starts)
-- ---------------------------------------------------------------------
create or replace function public.edit_booking(
  p_id uuid, p_start timestamptz, p_location text, p_area uuid, p_building text, p_unit text, p_contact text,
  p_notes text, p_items jsonb
) returns public.bookings
language plpgsql security definer set search_path = public as $$
declare v_b bookings; v_new bookings; v_end timestamptz; v_travel int := 0; v_late int; v_close boolean;
        v_old text[]; v_oldflag text[]; v_newn text[]; v_added text[]; v_removed text[]; v_flag text[]; r record; v_who text;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into v_b from bookings where id = p_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if v_b.status not in ('Confirmed', 'Arrived') then raise exception 'Services can be changed here only before the technician starts. After that, the technician adds extras and reception confirms them.'; end if;
  if p_location not in ('IS','HS') then raise exception 'Choose internal or home service'; end if;
  if p_location = 'HS' and (coalesce(trim(p_building),'') = '' or coalesce(trim(p_unit),'') = '' or p_area is null) then
    raise exception 'The address is required for home service';
  end if;
  if p_location = 'HS' then select travel_mins into v_travel from areas where id = p_area; end if;

  select coalesce(array_agg(name), '{}'), coalesce(array_agg(name) filter (where added_at_arrival), '{}')
    into v_old, v_oldflag from booking_lines where booking_id = p_id and status = 'active';

  delete from booking_blocks where booking_id = p_id;
  delete from booking_lines  where booking_id = p_id;
  v_end := public._build_booking(p_id, p_start, p_location, p_area, p_items);
  update bookings set start_at = p_start, end_at = v_end, location = p_location,
         area_id = case when p_location = 'HS' then p_area end, travel_mins = v_travel,
         addr_building = case when p_location = 'HS' then nullif(trim(p_building),'') end,
         addr_unit     = case when p_location = 'HS' then nullif(trim(p_unit),'') end,
         addr_contact  = case when p_location = 'HS' then nullif(trim(p_contact),'') end,
         notes = nullif(trim(p_notes), '')
   where id = p_id returning * into v_new;

  if v_b.status = 'Arrived' then
    select coalesce(array_agg(name), '{}') into v_newn from booking_lines where booking_id = p_id and status = 'active';
    v_added   := array(select unnest(v_newn) except all select unnest(v_old));
    v_removed := array(select unnest(v_old)  except all select unnest(v_newn));
    -- services already marked "added at arrival" keep their mark (unless removed again)
    v_flag := array(select unnest(v_oldflag) except all select unnest(v_removed)) || v_added;
    for r in select n as name, count(*)::int as c from unnest(v_flag) n group by n loop
      update booking_lines set added_at_arrival = true
       where id in (select id from booking_lines where booking_id = p_id and status = 'active' and name = r.name order by start_at desc limit r.c);
    end loop;
    if cardinality(v_added) > 0 or cardinality(v_removed) > 0 then
      select coalesce(full_name, role) into v_who from profiles where user_id = auth.uid();
      update bookings set arrival_change = jsonb_build_object('at', now(), 'by', coalesce(v_who, 'reception'), 'role', public.current_role_name(),
                                                              'added', to_jsonb(v_added), 'removed', to_jsonb(v_removed))
       where id = p_id returning * into v_new;
      perform public._event(p_id, 'changed_at_arrival', jsonb_build_object('added', to_jsonb(v_added), 'removed', to_jsonb(v_removed)));
    end if;
  end if;

  select late_change_hours into v_late from settings where id = 1;
  v_close := now() > v_b.start_at - make_interval(hours => v_late);
  insert into booking_events (booking_id, kind, detail)
  values (p_id, 'edited', jsonb_build_object('old_start', v_b.start_at, 'new_start', p_start, 'late', v_close));
  if v_close then
    insert into booking_events (booking_id, kind, detail) values (p_id, 'late_change', jsonb_build_object('action', 'edited'));
  end if;
  return v_new;
end $$;
grant execute on function public.edit_booking(uuid,timestamptz,text,uuid,text,text,text,text,jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- Extras during the visit: the technician adds, reception / manager confirms
-- ---------------------------------------------------------------------
drop function if exists public.add_line(uuid, uuid, int, uuid);
create or replace function public.add_line(p_booking uuid, p_service uuid, p_qty int default 1, p_tech uuid default null, p_reason text default null)
returns public.booking_lines
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); b bookings; s services; v_tech uuid; v_price numeric; v_line booking_lines; v_conf boolean;
begin
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if v_role = 'technician' and exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then
    perform public._lock_check(b, array['In Progress','Service Done']);
    v_tech := public.current_tech_id(); v_conf := false;                 -- always needs confirming
  elsif v_role = 'manager' then
    if b.status in ('Confirmed','Arrived') then raise exception 'The technician has not started yet. Use Edit booking to change the services.'; end if;
    perform public._lock_check(b, array['In Progress','Service Done']);
    if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for adding this service on the technician''s behalf'; end if;
    v_tech := p_tech; v_conf := true;
  elsif v_role = 'reception' then
    raise exception 'Extra services are added by the technician, and you confirm them here. Ask the technician to add it (or ask a manager).' using errcode = '42501';
  else raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_tech is null then raise exception 'Choose the technician who did the service'; end if;
  select * into s from services where id = p_service and active;
  if not found then raise exception 'Service not available'; end if;
  v_price := case when b.location = 'HS' then s.price_hs else s.price_is end;
  if v_price is null then raise exception '% is not offered for this type of booking (salon or home)', s.name; end if;
  if not exists (select 1 from technician_services ts where ts.technician_id = v_tech and ts.service_id = s.id) then
    raise exception 'That technician is not set up for %', s.name;
  end if;
  p_qty := greatest(coalesce(p_qty, 1), 1);
  insert into booking_lines (booking_id, group_no, service_id, code, name, duration_mins, list_price, price, qty,
                             technician_id, start_at, end_at, kind, reported_by, confirmed)
  values (p_booking, coalesce((select max(group_no) from booking_lines where booking_id = p_booking), 0) + 1, s.id, s.code, s.name,
          s.duration_mins, v_price, v_price, p_qty, v_tech, b.end_at, b.end_at + make_interval(mins => s.duration_mins * p_qty),
          'additional', case when v_role = 'manager' then 'manager' else 'technician' end, v_conf)
  returning * into v_line;
  if v_conf then perform public._discount_recheck(p_booking); end if;
  perform public._event(p_booking, 'line_added', jsonb_build_object('service', s.name, 'qty', p_qty, 'confirmed', v_conf, 'by', v_role)
                                                   || case when v_role = 'manager' then jsonb_build_object('reason', trim(p_reason)) else '{}'::jsonb end);
  if v_role = 'manager' then
    perform public._audit('jobs', 'extra added by manager', jsonb_build_object('item', b.ref, 'service', s.name, 'reason', trim(p_reason)));
  end if;
  return v_line;
end $$;
grant execute on function public.add_line(uuid, uuid, int, uuid, text) to authenticated;

drop function if exists public.confirm_line(uuid, boolean);
create or replace function public.confirm_line(p_line uuid, p_accept boolean default true, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  if not found or l.kind <> 'additional' or l.status <> 'active' or (l.confirmed and (p_accept or l.reported_by is distinct from 'technician')) then raise exception 'Nothing to confirm'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
  if p_accept then
    update booking_lines set confirmed = true where id = p_line;
    perform public._discount_recheck(l.booking_id);
    perform public._event(l.booking_id, 'line_confirmed', jsonb_build_object('service', l.name));
  else
    if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for rejecting this service (the technician will see it)'; end if;
    -- kept on the card as a cancelled line with the reason, so the technician can see what was rejected and why
    update booking_lines set status = 'cancelled', cancel_reason = trim(p_reason), cancelled_by = auth.uid(), cancelled_at = now() where id = p_line;
    if l.confirmed then perform public._discount_recheck(l.booking_id); end if;
    perform public._event(l.booking_id, 'line_rejected', jsonb_build_object('service', l.name, 'reason', trim(p_reason)));
  end if;
end $$;
grant execute on function public.confirm_line(uuid, boolean, text) to authenticated;

-- ---------------------------------------------------------------------
-- Technician's job summary: marks, arrival change, and rejected extras with the reason
-- ---------------------------------------------------------------------
create or replace function public.technician_job_summary(p_booking uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_tech uuid := public.current_tech_id(); v_b bookings; v_t record;
begin
  if v_role is null then return null; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech) then return null; end if;
  select * into v_b from bookings where id = p_booking;
  if not found then return null; end if;
  select * into v_t from booking_totals(p_booking);
  return jsonb_build_object(
    'booking', jsonb_build_object('id', v_b.id, 'ref', v_b.ref, 'customer_name', v_b.customer_name, 'location', v_b.location, 'status', v_b.status,
      'start_at', v_b.start_at, 'end_at', v_b.end_at, 'addr_building', v_b.addr_building, 'addr_unit', v_b.addr_unit, 'addr_contact', v_b.addr_contact,
      'vat_rate', v_b.vat_rate, 'discount_status', v_b.discount_status, 'notes', v_b.notes, 'arrival_change', v_b.arrival_change),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code, 'qty', l.qty, 'price', l.price, 'list_price', l.list_price,
        'price_type', l.price_type, 'price_confirmed', l.price_confirmed, 'confirmed', l.confirmed, 'kind', l.kind, 'reported_by', l.reported_by, 'combo_code', l.combo_code,
        'technician', t.name, 'mine', l.technician_id = v_tech, 'start_at', l.start_at, 'end_at', l.end_at, 'added_at_arrival', l.added_at_arrival) order by l.start_at, l.name)
        from booking_lines l join technicians t on t.id = l.technician_id where l.booking_id = p_booking and l.status = 'active'), '[]'::jsonb),
    'rejected', coalesce((select jsonb_agg(jsonb_build_object('name', l.name, 'reason', l.cancel_reason) order by l.cancelled_at)
        from booking_lines l where l.booking_id = p_booking and l.kind = 'additional' and l.status = 'cancelled' and l.technician_id = v_tech), '[]'::jsonb),
    'totals', jsonb_build_object('subtotal', v_t.subtotal, 'discount', v_t.discount, 'vat', v_t.vat, 'total', v_t.total));
end $$;
grant execute on function public.technician_job_summary(uuid) to authenticated;

-- ===== patch_21_propose_price.sql =====
-- Patch 21: the technician proposes the final price of a "from" service; reception accepts it or changes it. Safe to run more than once.
-- A proposal changes nothing by itself: totals, commission and the day's figures use only the price reception confirms.
alter table public.booking_lines add column if not exists proposed_price  numeric(10,2);
alter table public.booking_lines add column if not exists proposed_reason text;
alter table public.booking_lines add column if not exists proposed_at     timestamptz;

create or replace function public.propose_price(p_line uuid, p_price numeric, p_reason text default null)
returns public.booking_lines
language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings;
begin
  if public.current_role_name() is distinct from 'technician' then raise exception 'Only the technician who did the service proposes the price' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  if not found or l.technician_id is distinct from public.current_tech_id() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['In Progress','Service Done']);
  if l.status <> 'active' then raise exception 'This service is cancelled'; end if;
  if l.price_type <> 'from' or l.combo_id is not null then raise exception 'This service has a fixed price'; end if;
  if l.price_confirmed then raise exception 'Reception has already confirmed the final price'; end if;
  if p_price is null or p_price < l.list_price then
    raise exception 'The final price cannot be below the starting price (%)', to_char(l.list_price, 'FM999990.00');
  end if;
  p_price := round(p_price, 2);
  if p_price <> l.list_price and coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the higher price'; end if;
  update booking_lines set proposed_price = p_price, proposed_reason = nullif(left(trim(coalesce(p_reason, '')), 80), ''), proposed_at = now()
   where id = p_line returning * into l;
  perform public._event(l.booking_id, 'price_proposed', jsonb_build_object('service', l.name, 'proposed', p_price, 'base', l.list_price, 'reason', p_reason));
  return l;
end $$;
grant execute on function public.propose_price(uuid, numeric, text) to authenticated;

-- the technician's job summary also carries the proposal and the reason of the final price
create or replace function public.technician_job_summary(p_booking uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_tech uuid := public.current_tech_id(); v_b bookings; v_t record;
begin
  if v_role is null then return null; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech) then return null; end if;
  select * into v_b from bookings where id = p_booking;
  if not found then return null; end if;
  select * into v_t from booking_totals(p_booking);
  return jsonb_build_object(
    'booking', jsonb_build_object('id', v_b.id, 'ref', v_b.ref, 'customer_name', v_b.customer_name, 'location', v_b.location, 'status', v_b.status,
      'start_at', v_b.start_at, 'end_at', v_b.end_at, 'addr_building', v_b.addr_building, 'addr_unit', v_b.addr_unit, 'addr_contact', v_b.addr_contact,
      'vat_rate', v_b.vat_rate, 'discount_status', v_b.discount_status, 'notes', v_b.notes, 'arrival_change', v_b.arrival_change),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code, 'qty', l.qty, 'price', l.price, 'list_price', l.list_price,
        'price_type', l.price_type, 'price_confirmed', l.price_confirmed, 'price_reason', l.price_reason, 'proposed_price', l.proposed_price, 'proposed_reason', l.proposed_reason,
        'confirmed', l.confirmed, 'kind', l.kind, 'reported_by', l.reported_by, 'combo_code', l.combo_code,
        'technician', t.name, 'mine', l.technician_id = v_tech, 'start_at', l.start_at, 'end_at', l.end_at, 'added_at_arrival', l.added_at_arrival) order by l.start_at, l.name)
        from booking_lines l join technicians t on t.id = l.technician_id where l.booking_id = p_booking and l.status = 'active'), '[]'::jsonb),
    'rejected', coalesce((select jsonb_agg(jsonb_build_object('name', l.name, 'reason', l.cancel_reason) order by l.cancelled_at)
        from booking_lines l where l.booking_id = p_booking and l.kind = 'additional' and l.status = 'cancelled' and l.technician_id = v_tech), '[]'::jsonb),
    'totals', jsonb_build_object('subtotal', v_t.subtotal, 'discount', v_t.discount, 'vat', v_t.vat, 'total', v_t.total));
end $$;
grant execute on function public.technician_job_summary(uuid) to authenticated;

-- ===== patch_22_closed_day_guard.sql =====
-- Patch 22: nothing can be added to a day that has already been closed. Safe to run more than once.
-- Without this, a card completed or a refund approved after "Close the day" would be missing from the closed snapshot.
-- To change a closed day, a manager first reopens it (Close the day -> Reopen).

create or replace function public._day_is_closed(p_ts timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.daily_closes where day = (p_ts at time zone 'Asia/Dubai')::date)
$$;

create or replace function public._closed_day_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_ts timestamptz;
begin
  if TG_TABLE_NAME = 'bookings' then
    if TG_OP = 'INSERT' then v_ts := new.start_at;
    elsif new.start_at is distinct from old.start_at then v_ts := new.start_at;
    end if;
    if v_ts is not null and public._day_is_closed(v_ts) then
      raise exception 'That day is closed. Ask a manager to reopen the day first (Close the day, then Reopen)';
    end if;
    if TG_OP = 'UPDATE' and new.status = 'Completed' and old.status <> 'Completed' and public._day_is_closed(now()) then
      raise exception 'Today is closed, so a job card cannot be completed now. Ask a manager to reopen the day first (Close the day, then Reopen)';
    end if;
  elsif TG_TABLE_NAME = 'booking_refunds' then
    if (TG_OP = 'INSERT' or (new.status = 'approved' and old.status is distinct from 'approved')) and public._day_is_closed(now()) then
      raise exception 'Today is closed, so a refund cannot be requested or approved now. Ask a manager to reopen the day first (Close the day, then Reopen)';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_closed_day_guard on public.bookings;
create trigger trg_closed_day_guard before insert or update on public.bookings
  for each row execute function public._closed_day_guard();
drop trigger if exists trg_closed_day_guard on public.booking_refunds;
create trigger trg_closed_day_guard before insert or update on public.booking_refunds
  for each row execute function public._closed_day_guard();

-- Part 2: signed-out visitors (the anon role) can no longer call any of the database functions.
-- Each function already refused them from inside, but a locked door is better than a refusal behind an open one.
-- Signed-in staff keep exactly the access they have now; the website never calls a function before login.
do $$
declare f record; v_auth boolean;
begin
  for f in
    select p.oid, p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef and p.prokind = 'f'
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')   -- not part of an extension
  loop
    v_auth := to_regrole('authenticated') is not null and has_function_privilege('authenticated', f.oid, 'execute');
    execute format('revoke execute on function %s from public', f.sig);
    if to_regrole('anon') is not null then execute format('revoke execute on function %s from anon', f.sig); end if;
    if v_auth then execute format('grant execute on function %s to authenticated', f.sig); end if;
    if to_regrole('service_role') is not null then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
  -- functions created by later patches start without access for signed-out visitors too
  begin
    execute 'alter default privileges in schema public revoke execute on functions from public';
    if to_regrole('anon') is not null then execute 'alter default privileges in schema public revoke execute on functions from anon'; end if;
  exception when others then
    raise notice 'Could not change the default function privileges (%). Run checks/rls_check.sql after each patch instead.', sqlerrm;
  end;
end $$;

-- ===== patch_23_invoice_rules.sql =====
-- Patch 23: invoice number and POS total on every job card, checks at close, database version log.
-- Run in Supabase -> SQL Editor. Safe to run twice. Run it BEFORE using the new version of the website.

-- 1. Columns and the invoice key (ignores case, spaces and dashes)
alter table public.bookings add column if not exists pos_total numeric(10,2);
alter table public.bookings add column if not exists invoice_pending boolean not null default false;

create or replace function public._invoice_key(t text) returns text language sql immutable as
$$ select lower(regexp_replace(coalesce(t, ''), '[^A-Za-z0-9]', '', 'g')) $$;

-- one invoice number per job card. If live data already holds a repeated number the index is skipped and the repeats are listed.
do $$
declare v_dups text;
begin
  select string_agg(k || ' (' || n || ' cards)', ', ') into v_dups from (
    select public._invoice_key(external_invoice_no) k, count(*) n from public.bookings
     where nullif(public._invoice_key(external_invoice_no), '') is not null group by 1 having count(*) > 1) d;
  if v_dups is null then
    create unique index if not exists uq_bookings_invoice_key on public.bookings (public._invoice_key(external_invoice_no)) where nullif(public._invoice_key(external_invoice_no), '') is not null;
  else
    raise notice 'The one-invoice-per-card index was NOT created because these numbers are used more than once: %. Fix them (reopen the card and correct it), then run this patch again. The checks inside complete_booking still apply to new cards.', v_dups;
  end if;
end $$;

-- 2. Completing a card (replaces the old 3-argument version, so it cannot be used to skip the new rules)
drop function if exists public.complete_booking(uuid, text, jsonb);
CREATE OR REPLACE FUNCTION public.complete_booking(p_booking uuid, p_invoice_no text DEFAULT NULL::text, p_tips jsonb DEFAULT '[]'::jsonb, p_pos_total numeric DEFAULT NULL::numeric, p_pos_unavailable boolean DEFAULT false)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_key text; v_inv text := nullif(trim(coalesce(p_invoice_no, '')), ''); v_other record; b bookings; v_total numeric; v_paid numeric; tip jsonb; v_amt numeric; v_rows record; v_left numeric; v_n int; v_i int; v_share numeric; v_sum numeric; v_w numeric; v_split jsonb; e record;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status = 'Completed' then raise exception 'Already completed'; end if;
  if b.status = 'Service Done' or (b.status = 'In Progress' and public.current_role_name() = 'manager') then null;
  else raise exception 'The technician must finish the service first (status is %)', b.status; end if;
  if exists (select 1 from booking_lines where booking_id = p_booking and not confirmed) then
    raise exception 'Confirm or reject the extra services the technician reported first';
  end if;
  if b.discount_status = 'pending' then raise exception 'A discount is waiting for manager approval'; end if;
  select total into v_total from public.booking_totals(p_booking);
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  if abs(v_total - v_paid) > 0.004 then
    raise exception 'Payments (%) must equal the total (%)', to_char(v_paid, 'FM999990.00'), to_char(v_total, 'FM999990.00');
  end if;

  -- invoice rules (Patch 23): the POS invoice number and total are required unless the POS is not available
  if p_pos_unavailable then
    v_inv := null; p_pos_total := null;
  else
    if v_inv is null then raise exception 'Enter the invoice number from the POS (or tick that the POS is not available)'; end if;
    v_key := public._invoice_key(v_inv);
    if length(v_key) < 3 or v_key !~ '[0-9]' or v_key ~ '^(.)\1*$' then raise exception 'This does not look like an invoice number'; end if;
    select o.ref, o.customer_name into v_other from bookings o where o.id <> p_booking and o.external_invoice_no is not null and public._invoice_key(o.external_invoice_no) = v_key limit 1;
    if found then raise exception 'Invoice % is already on card % (%). One invoice belongs to one job card.', v_inv, v_other.ref, coalesce(v_other.customer_name, '—'); end if;
    if p_pos_total is null or p_pos_total < 0 then raise exception 'Enter the invoice total from the POS'; end if;
    p_pos_total := round(p_pos_total, 2);
  end if;

  delete from booking_tips where booking_id = p_booking and status = 'owed';
  for tip in select * from jsonb_array_elements(coalesce(p_tips, '[]'::jsonb)) loop
    v_amt := round((tip->>'amount')::numeric, 2);
    if v_amt is null or v_amt <= 0 then continue; end if;
    if coalesce(tip->>'method', '') = 'Cash' or not ((tip->>'method') = any (coalesce((select payment_methods from public.settings where id = 1), array[]::text[]))) then raise exception 'Choose a tip method from the list (cash tips are not recorded)'; end if;
    v_split := tip->'split';
    if v_split is not null and v_split <> 'null'::jsonb and v_split <> '{}'::jsonb then
      select coalesce(sum(value::numeric), 0) into v_sum from jsonb_each_text(v_split);
      if abs(v_sum - v_amt) > 0.004 then raise exception 'The tip split must add up to the tip amount'; end if;
      for e in select key::uuid as tid, value::numeric as amt from jsonb_each_text(v_split) loop
        if e.amt > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, e.tid, tip->>'method', round(e.amt, 2)); end if;
      end loop;
    else
      -- default: in proportion to each technician's adjusted price on this job
      select count(*), coalesce(sum(w), 0) into v_n, v_w from (
        select technician_id, sum(price * qty) as w from booking_lines where booking_id = p_booking and status = 'active' and confirmed group by technician_id) x;
      if v_n = 0 then raise exception 'No technician to give the tip to'; end if;
      v_left := v_amt; v_i := 0;
      for v_rows in select technician_id, sum(price * qty) as w from booking_lines
                     where booking_id = p_booking and status = 'active' and confirmed group by technician_id order by technician_id loop
        v_i := v_i + 1;
        v_share := case when v_i = v_n then v_left when v_w = 0 then round(v_amt / v_n, 2) else round(v_amt * v_rows.w / v_w, 2) end;
        v_left := v_left - v_share;
        if v_share > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, v_rows.technician_id, tip->>'method', v_share); end if;
      end loop;
    end if;
  end loop;

  update bookings set status = 'Completed', completed_at = now(), external_invoice_no = v_inv, pos_total = p_pos_total, invoice_pending = coalesce(p_pos_unavailable, false)
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'completed', jsonb_build_object('total', v_total, 'invoice', v_inv, 'pos_total', p_pos_total, 'invoice_pending', coalesce(p_pos_unavailable, false)));
  return b;
end $function$;
revoke execute on function public.complete_booking(uuid, text, jsonb, numeric, boolean) from public, anon;
grant execute on function public.complete_booking(uuid, text, jsonb, numeric, boolean) to authenticated;

-- 3. Add the invoice later (a completed card is otherwise locked; only these two fields can change)
create or replace function public.add_invoice(p_booking uuid, p_invoice_no text, p_pos_total numeric)
returns public.bookings language plpgsql security definer set search_path = public as $$
declare b bookings; v_inv text := nullif(trim(coalesce(p_invoice_no, '')), ''); v_key text; v_other record;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status <> 'Completed' or not b.invoice_pending then raise exception 'This card is not waiting for an invoice number'; end if;
  if public._day_is_closed(b.completed_at) then raise exception 'That day is closed. Ask a manager to reopen the day first (Close the day, then Reopen)'; end if;
  if v_inv is null then raise exception 'Enter the invoice number from the POS'; end if;
  v_key := public._invoice_key(v_inv);
  if length(v_key) < 3 or v_key !~ '[0-9]' or v_key ~ '^(.)\1*$' then raise exception 'This does not look like an invoice number'; end if;
  select o.ref, o.customer_name into v_other from bookings o where o.id <> p_booking and o.external_invoice_no is not null and public._invoice_key(o.external_invoice_no) = v_key limit 1;
  if found then raise exception 'Invoice % is already on card % (%). One invoice belongs to one job card.', v_inv, v_other.ref, coalesce(v_other.customer_name, '—'); end if;
  if p_pos_total is null or p_pos_total < 0 then raise exception 'Enter the invoice total from the POS'; end if;
  update bookings set external_invoice_no = v_inv, pos_total = round(p_pos_total, 2), invoice_pending = false where id = p_booking returning * into b;
  perform public._event(p_booking, 'invoice_added', jsonb_build_object('invoice', v_inv, 'pos_total', round(p_pos_total, 2)));
  perform public._audit('jobs', 'invoice added later', jsonb_build_object('item', b.ref, 'invoice', v_inv, 'pos_total', round(p_pos_total, 2)));
  return b;
end $$;
revoke execute on function public.add_invoice(uuid, text, numeric) from public, anon;
grant execute on function public.add_invoice(uuid, text, numeric) to authenticated;

-- 4. Invoice problems for one day (cards completed that day)
create or replace function public.day_invoice_issues(p_day date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_from timestamptz; v_to timestamptz;
begin
  if not public.is_front_desk() and public.current_role_name() is distinct from 'owner' then raise exception 'Not allowed' using errcode = '42501'; end if;
  v_from := p_day::timestamp at time zone 'Asia/Dubai'; v_to := (p_day + 1)::timestamp at time zone 'Asia/Dubai';
  return coalesce((select jsonb_agg(x order by x->>'ref') from (
    select jsonb_build_object('booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'kind', 'missing', 'card_total', t.total, 'pos_total', null) x
      from bookings b cross join lateral public.booking_totals(b.id) t
     where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to and b.invoice_pending
    union all
    select jsonb_build_object('booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'kind', 'differs', 'card_total', t.total, 'pos_total', b.pos_total)
      from bookings b cross join lateral public.booking_totals(b.id) t
     where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to and not b.invoice_pending and b.pos_total is not null and abs(b.pos_total - t.total) > 0.004
  ) q), '[]'::jsonb);
end $$;
revoke execute on function public.day_invoice_issues(date) from public, anon;
grant execute on function public.day_invoice_issues(date) to authenticated;

-- 5. Closing the day: a missing invoice stops it; a total that differs needs a note
create or replace function public.close_day(p_day date, p_note text default null, p_counted numeric default null, p_cash_reason text default null)
returns public.daily_closes language plpgsql security definer set search_path = public as $$
declare s jsonb; c daily_closes; v_exp numeric; v_diff numeric; v_iss jsonb; v_miss int; v_dif int;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_day > (now() at time zone 'Asia/Dubai')::date then raise exception 'A future day cannot be closed'; end if;
  if exists (select 1 from daily_closes where day = p_day) then raise exception 'This day is already closed'; end if;
  s := public.day_summary(p_day);
  if jsonb_array_length(s->'unresolved') > 0 then raise exception 'Resolve the % open item(s) first', jsonb_array_length(s->'unresolved'); end if;
  v_iss := public.day_invoice_issues(p_day);
  select count(*) filter (where x->>'kind' = 'missing'), count(*) filter (where x->>'kind' = 'differs') into v_miss, v_dif from jsonb_array_elements(v_iss) x;
  if v_miss > 0 then raise exception 'Add the invoice number to the % card(s) marked "Invoice missing" first', v_miss; end if;
  if v_dif > 0 and coalesce(trim(p_note), '') = '' then raise exception '% card(s) have a POS total that differs from the card total. Write a note about it first', v_dif; end if;
  if p_counted is null or p_counted < 0 then raise exception 'Enter the cash counted in the drawer'; end if;
  v_exp := coalesce((select sum((x->>'amount')::numeric) from jsonb_array_elements(s->'payments') x where x->>'method' = 'Cash'), 0)
         - coalesce((select sum((x->>'amount')::numeric) from jsonb_array_elements(s->'refunds') x where x->>'method' = 'Cash'), 0);
  v_diff := round(p_counted - v_exp, 2);
  if v_diff <> 0 and coalesce(trim(p_cash_reason), '') = '' then raise exception 'The cash is % AED %. Give a reason', case when v_diff < 0 then 'short by' else 'over by' end, abs(v_diff); end if;
  insert into daily_closes (day, snapshot, note, cash_expected, cash_counted, cash_diff, cash_reason)
  values (p_day, (s - 'closed') || jsonb_build_object('invoice_issues', v_iss), nullif(trim(p_note), ''), v_exp, p_counted, v_diff, nullif(trim(p_cash_reason), '')) returning * into c;
  perform public._audit('close', 'closed day', jsonb_build_object('item', p_day, 'cash_expected', v_exp, 'cash_counted', p_counted, 'difference', v_diff, 'reason', nullif(trim(p_cash_reason), ''), 'pos_totals_differ', v_dif));
  return c;
end $$;
revoke execute on function public.close_day(date, text, numeric, text) from public, anon;
grant execute on function public.close_day(date, text, numeric, text) to authenticated;

-- 6. Database version log (every future patch adds a row at its end)
create table if not exists public.patch_log (
  patch      int primary key,
  name       text not null,
  applied_at timestamptz not null default now(),
  note       text
);
alter table public.patch_log enable row level security;
drop policy if exists patch_log_read on public.patch_log;
create policy patch_log_read on public.patch_log for select to authenticated using (public.current_role_name() is not null);
grant select on public.patch_log to authenticated;
insert into public.patch_log (patch, name, note) values (22, 'Patches 13 to 22', 'Recorded as the starting point when the version log was added; earlier dates were not tracked') on conflict (patch) do nothing;
insert into public.patch_log (patch, name) values (23, 'Invoice rules, POS total, version log') on conflict (patch) do nothing;

create or replace function public.db_patch_level() returns int language sql stable security definer set search_path = public as
$$ select coalesce(max(patch), 0) from public.patch_log $$;
revoke execute on function public.db_patch_level() from public, anon;
grant execute on function public.db_patch_level() to authenticated;

-- ===== patch_24_absences.sql =====
-- Patch 24: absences on the Roster (type + a group id so one range can be cancelled together).
-- Run Patch 23 first. Safe to run more than once.
alter table public.roster_overrides add column if not exists absence_type  text;
alter table public.roster_overrides add column if not exists absence_group uuid;
do $$ begin
  alter table public.roster_overrides add constraint roster_absence_type_chk
    check (absence_type is null or absence_type in ('Annual leave', 'Sick leave', 'Unpaid leave', 'Other'));
exception when duplicate_object then null; end $$;
create index if not exists roster_absence_group_idx on public.roster_overrides (absence_group) where absence_group is not null;

insert into public.patch_log (patch, name) values (24, 'Absences on the roster') on conflict (patch) do nothing;

-- ===== patch_25_technician_progress.sql =====
-- Patch 25: each technician starts and finishes their own part of a job card.
--  * booking_lines get tech_started_at / tech_done_at (set for all of one technician's lines at once)
--  * the booking becomes "In Progress" when the first technician starts and "Service Done" when EVERY technician has finished
--  * an extra service added after a technician finished puts the card back to "In Progress" (trigger)
--  * reception/manager can mark one technician's part done (front_mark_tech_done), recorded in the log
--  * the technician's job summary no longer returns discount or VAT, and technicians can no longer call booking_totals directly
-- Run Patch 24 first. Safe to run more than once.

alter table public.booking_lines add column if not exists tech_started_at timestamptz;
alter table public.booking_lines add column if not exists tech_done_at    timestamptz;

-- History: cards that were already finished or running keep a consistent state.
update public.booking_lines l set tech_started_at = coalesce(l.tech_started_at, b.started_at, b.done_at),
                                  tech_done_at    = coalesce(l.tech_done_at, b.done_at, now())
  from public.bookings b
 where b.id = l.booking_id and l.status = 'active' and b.status in ('Service Done', 'Completed') and l.tech_done_at is null;
update public.booking_lines l set tech_started_at = coalesce(l.tech_started_at, b.started_at)
  from public.bookings b
 where b.id = l.booking_id and l.status = 'active' and b.status = 'In Progress' and l.tech_started_at is null and b.started_at is not null;

-- In Progress <-> Service Done follows the lines: Service Done only when every live line is finished.
create or replace function public._recheck_done(p_booking uuid)
returns void language plpgsql security definer set search_path = public as $$
declare b bookings; v_open boolean; v_any boolean;
begin
  select * into b from bookings where id = p_booking for update;
  if not found then return; end if;
  select exists (select 1 from booking_lines where booking_id = p_booking and status = 'active' and tech_done_at is null),
         exists (select 1 from booking_lines where booking_id = p_booking and status = 'active')
    into v_open, v_any;
  if b.status = 'In Progress' and v_any and not v_open then
    update bookings set status = 'Service Done', done_at = now() where id = p_booking;
    insert into booking_events (booking_id, kind, detail) values (p_booking, 'service_done', jsonb_build_object('by', 'all_technicians'));
  elsif b.status = 'Service Done' and v_open then
    update bookings set status = 'In Progress', done_at = null where id = p_booking;
    insert into booking_events (booking_id, kind, detail) values (p_booking, 'reopened', jsonb_build_object('reason', 'unfinished service added'));
  end if;
end $$;
revoke execute on function public._recheck_done(uuid) from public, anon, authenticated;

create or replace function public._lines_recheck() returns trigger language plpgsql security definer set search_path = public as $$
begin perform public._recheck_done(new.booking_id); return null; end $$;
drop trigger if exists trg_lines_recheck on public.booking_lines;
create trigger trg_lines_recheck after insert or update of status, tech_done_at on public.booking_lines
  for each row execute function public._lines_recheck();

-- Start / finish: per technician. (Front desk actions are unchanged except that "Service Done" finishes every technician.)
create or replace function public.set_booking_status(p_id uuid, p_status text, p_reason text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_b bookings; v_mine boolean; v_late int; v_me uuid := public.current_tech_id();
begin
  select * into v_b from bookings where id = p_id for update;
  if not found then raise exception 'Booking not found'; end if;
  v_mine := v_role = 'technician' and exists (select 1 from booking_lines l where l.booking_id = p_id and l.technician_id = v_me and l.status = 'active');

  if v_role in ('reception','manager') then
    if p_status = 'Arrived' then
      if v_b.status <> 'Confirmed' then raise exception 'Only a Confirmed booking can be marked Arrived'; end if;
      if v_b.location = 'HS' then raise exception 'Home service bookings start when the technician arrives'; end if;
      update bookings set status = 'Arrived', arrived_at = now(), arrived_by = auth.uid() where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind) values (p_id, 'arrived');
    elsif p_status = 'Confirmed' then
      if v_b.status <> 'Arrived' or v_b.started_at is not null then
        if v_role <> 'manager' or v_b.status not in ('In Progress','Arrived') then
          raise exception 'Arrival can only be undone before the technician has started';
        end if;
      end if;
      update bookings set status = 'Confirmed', arrived_at = null, arrived_by = null, started_at = null where id = p_id returning * into v_b;
      update booking_lines set tech_started_at = null, tech_done_at = null where booking_id = p_id;
      insert into booking_events (booking_id, kind) values (p_id, 'arrival_undone');
    elsif p_status in ('Cancelled','No Show') then
      if v_b.status not in ('Confirmed','Arrived') and not (v_role = 'manager' and v_b.status = 'In Progress') then
        raise exception 'This booking can no longer be cancelled';
      end if;
      if p_status = 'Cancelled' and coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the cancellation'; end if;
      select late_change_hours into v_late from settings where id = 1;
      update bookings set status = p_status where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind, detail) values (p_id, lower(replace(p_status, ' ', '_')), jsonb_build_object('reason', p_reason));
      if p_status = 'Cancelled' and now() > v_b.start_at - make_interval(hours => v_late) then
        insert into booking_events (booking_id, kind, detail) values (p_id, 'late_change', jsonb_build_object('action', 'cancelled'));
      end if;
    elsif p_status = 'Service Done' then
      -- the whole card (every technician), when the technicians have not: recorded in the log
      if not (v_b.status in ('Arrived','In Progress') or (v_b.location = 'HS' and v_b.status = 'Confirmed')) then
        raise exception 'The service can only be marked done after the customer has arrived';
      end if;
      update bookings set status = 'Service Done', done_at = now(), started_at = coalesce(started_at, now()) where id = p_id returning * into v_b;
      update booking_lines set tech_started_at = coalesce(tech_started_at, now()), tech_done_at = coalesce(tech_done_at, now()) where booking_id = p_id and status = 'active';
      insert into booking_events (booking_id, kind, detail) values (p_id, 'service_done', jsonb_build_object('by', 'front_desk', 'note', p_reason));
    elsif p_status = 'In Progress' then
      raise exception 'The technician starts the service';
    else
      raise exception 'Unsupported status change';
    end if;
  elsif v_mine then
    if p_status = 'In Progress' then
      if (v_b.location = 'IS' and v_b.status = 'Arrived') or (v_b.location = 'HS' and v_b.status = 'Confirmed') then
        update bookings set status = 'In Progress', started_at = now() where id = p_id returning * into v_b;
        insert into booking_events (booking_id, kind) values (p_id, 'started');
      elsif v_b.status <> 'In Progress' then
        raise exception 'This booking is not ready to start';
      end if;
      if exists (select 1 from booking_lines where booking_id = p_id and technician_id = v_me and status = 'active' and tech_started_at is not null) then
        raise exception 'You have already started';
      end if;
      update booking_lines set tech_started_at = now() where booking_id = p_id and technician_id = v_me and status = 'active' and tech_started_at is null;
      insert into booking_events (booking_id, kind, detail) values (p_id, 'tech_started', jsonb_build_object('technician', v_me));
    elsif p_status = 'Service Done' then
      if v_b.status <> 'In Progress' then raise exception 'Start the service first'; end if;
      if not exists (select 1 from booking_lines where booking_id = p_id and technician_id = v_me and status = 'active' and tech_started_at is not null) then
        raise exception 'Start your part of the service first';
      end if;
      update booking_lines set tech_done_at = now() where booking_id = p_id and technician_id = v_me and status = 'active' and tech_done_at is null;
      insert into booking_events (booking_id, kind, detail) values (p_id, 'tech_done', jsonb_build_object('technician', v_me));
      select * into v_b from bookings where id = p_id;      -- the trigger moves the card to Service Done when every technician has finished
    else
      raise exception 'Not allowed' using errcode = '42501';
    end if;
  else
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return v_b;
end $$;
grant execute on function public.set_booking_status(uuid,text,text) to authenticated;

-- Reception / manager: mark ONE technician's part as done (when that technician forgot)
create or replace function public.front_mark_tech_done(p_booking uuid, p_tech uuid, p_reason text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare v_b bookings; v_name text;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into v_b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if v_b.status not in ('Arrived','In Progress') then raise exception 'Only a running job can be marked done'; end if;
  select name into v_name from technicians where id = p_tech;
  if not exists (select 1 from booking_lines where booking_id = p_booking and technician_id = p_tech and status = 'active') then raise exception 'That technician has no service on this booking'; end if;
  if v_b.status = 'Arrived' then update bookings set status = 'In Progress', started_at = coalesce(started_at, now()) where id = p_booking; end if;
  update booking_lines set tech_started_at = coalesce(tech_started_at, now()), tech_done_at = coalesce(tech_done_at, now())
   where booking_id = p_booking and technician_id = p_tech and status = 'active';
  insert into booking_events (booking_id, kind, detail) values (p_booking, 'tech_done', jsonb_build_object('technician', p_tech, 'by', 'front_desk', 'note', p_reason));
  perform public._audit('jobs', 'technician part marked done by front desk', jsonb_build_object('item', v_b.ref, 'technician', v_name));
  select * into v_b from bookings where id = p_booking;
  return v_b;
end $$;
revoke execute on function public.front_mark_tech_done(uuid, uuid, text) from public, anon;
grant execute on function public.front_mark_tech_done(uuid, uuid, text) to authenticated;

-- Technician's job summary: all services and prices, who does what and each technician's progress. No discount, no VAT, no total.
create or replace function public.technician_job_summary(p_booking uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_tech uuid := public.current_tech_id(); v_b bookings; v_t record; v_tech_role boolean;
begin
  if v_role is null then return null; end if;
  v_tech_role := v_role = 'technician';
  if v_tech_role and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech) then return null; end if;
  select * into v_b from bookings where id = p_booking;
  if not found then return null; end if;
  select * into v_t from booking_totals(p_booking);
  return jsonb_build_object(
    'booking', jsonb_build_object('id', v_b.id, 'ref', v_b.ref, 'customer_name', v_b.customer_name, 'location', v_b.location, 'status', v_b.status,
      'start_at', v_b.start_at, 'end_at', v_b.end_at, 'addr_building', v_b.addr_building, 'addr_unit', v_b.addr_unit, 'addr_contact', v_b.addr_contact,
      'notes', v_b.notes, 'arrival_change', v_b.arrival_change, 'done_at', v_b.done_at)
      || case when v_tech_role then '{}'::jsonb else jsonb_build_object('vat_rate', v_b.vat_rate, 'discount_status', v_b.discount_status) end,
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code, 'qty', l.qty, 'price', l.price, 'list_price', l.list_price,
        'price_type', l.price_type, 'price_confirmed', l.price_confirmed, 'price_reason', l.price_reason, 'proposed_price', l.proposed_price, 'proposed_reason', l.proposed_reason,
        'confirmed', l.confirmed, 'kind', l.kind, 'reported_by', l.reported_by, 'combo_code', l.combo_code,
        'technician', t.name, 'technician_id', l.technician_id, 'mine', l.technician_id = v_tech, 'start_at', l.start_at, 'end_at', l.end_at, 'added_at_arrival', l.added_at_arrival,
        'tech_started_at', l.tech_started_at, 'tech_done_at', l.tech_done_at) order by l.start_at, l.name)
        from booking_lines l join technicians t on t.id = l.technician_id where l.booking_id = p_booking and l.status = 'active'), '[]'::jsonb),
    'progress', coalesce((select jsonb_agg(jsonb_build_object('technician_id', x.tid, 'technician', x.name, 'mine', x.tid = v_tech, 'started_at', x.started,
                 'done_at', case when x.open = 0 then x.done end) order by x.first_start)
        from (select l.technician_id as tid, t.name, min(l.tech_started_at) as started, max(l.tech_done_at) as done, min(l.start_at) as first_start,
                     count(*) filter (where l.tech_done_at is null) as open
                from booking_lines l join technicians t on t.id = l.technician_id
               where l.booking_id = p_booking and l.status = 'active' group by l.technician_id, t.name) x), '[]'::jsonb),
    'rejected', coalesce((select jsonb_agg(jsonb_build_object('name', l.name, 'reason', l.cancel_reason) order by l.cancelled_at)
        from booking_lines l where l.booking_id = p_booking and l.kind = 'additional' and l.status = 'cancelled' and l.technician_id = v_tech), '[]'::jsonb),
    'totals', case when v_tech_role then jsonb_build_object('subtotal', v_t.subtotal)
                   else jsonb_build_object('subtotal', v_t.subtotal, 'discount', v_t.discount, 'vat', v_t.vat, 'total', v_t.total) end);
end $$;
grant execute on function public.technician_job_summary(uuid) to authenticated;

-- Technicians must not read discounts through booking_totals(): only the database's own functions use it.
revoke execute on function public.booking_totals(uuid) from public, anon, authenticated;

insert into public.patch_log (patch, name) values (25, 'Technician start/done per technician') on conflict (patch) do nothing;

-- ===== patch_26_reassign_started.sql =====
-- Patch 26: a service that a technician has already started cannot be moved to someone else while the job is running
create or replace function public._reassign_line(p_line uuid, p_tech uuid, p_reason text, p_manager boolean)
returns void language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings; t technicians; v_buffer int; v_hs boolean; v_from text; v_from_name text;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the change'; end if;
  select * into l from booking_lines where id = p_line for update;
  if not found then raise exception 'Service line not found'; end if;
  if l.status <> 'active' then raise exception 'This service line was cancelled'; end if;
  select * into b from bookings where id = l.booking_id for update;
  if b.status in ('Cancelled','No Show') then raise exception 'This booking is % and cannot be changed', b.status; end if;
  if b.status = 'Completed' then
    if not p_manager then raise exception 'Only a manager can change a completed job card'; end if;
    if exists (select 1 from daily_closes where day = (coalesce(b.completed_at, b.start_at) at time zone 'Asia/Dubai')::date) then
      raise exception 'This day is closed. Reopen the day first'; end if;
    if exists (select 1 from booking_tips where booking_id = b.id) then raise exception 'Tips were already recorded for this job. Reopen the job card first'; end if;
  end if;
  select name into v_from_name from technicians where id = l.technician_id;
  if b.status in ('In Progress','Service Done') and l.tech_started_at is not null then raise exception '% has already started this service, so it cannot be moved to someone else', coalesce(v_from_name, 'The technician'); end if;
  if l.technician_id = p_tech then raise exception 'That technician already has this service'; end if;
  select * into t from technicians where id = p_tech;
  if not found or not t.active then raise exception 'Technician not available'; end if;
  if not exists (select 1 from technician_services ts where ts.technician_id = p_tech and ts.service_id = l.service_id) then raise exception '% is not set up for %', t.name, l.name; end if;
  if not public.works_on(p_tech, (l.start_at at time zone 'Asia/Dubai')::date) then raise exception '% is not working on that day', t.name; end if;
  v_hs := b.location = 'HS';
  if v_hs and not t.does_home then raise exception '% does not do home service', t.name; end if;
  select name into v_from from technicians where id = l.technician_id;
  select buffer_minutes into v_buffer from settings where id = 1;
  update booking_lines set technician_id = p_tech where id = p_line;
  begin
    delete from booking_blocks where booking_id = b.id;
    insert into booking_blocks (booking_id, technician_id, block_start, block_end, active)
    select b.id, technician_id,
           min(start_at) - make_interval(mins => case when v_hs then b.travel_mins else 0 end),
           max(end_at) + make_interval(mins => case when v_hs then b.travel_mins else v_buffer end), true
      from booking_lines where booking_id = b.id and status = 'active' group by technician_id;
  exception when exclusion_violation then
    raise exception '% is already booked at that time', t.name;
  end;
  perform public._event(b.id, 'reassigned', jsonb_build_object('service', l.name, 'from', v_from, 'to', t.name, 'reason', trim(p_reason)));
  perform public._audit('jobs', 'reassigned service', jsonb_build_object('item', b.ref, 'service', l.name, 'from', v_from, 'to', t.name, 'reason', trim(p_reason)));
end $$;

revoke execute on function public._reassign_line(uuid, uuid, text, boolean) from public, anon, authenticated;

insert into public.patch_log (patch, name) values (26, 'Reassign blocked after start') on conflict (patch) do nothing;

-- ===== patch_27_rejected_extras.sql =====
-- Patch 27: a rejected (cancelled) extra service no longer blocks completing the job card
CREATE OR REPLACE FUNCTION public.complete_booking(p_booking uuid, p_invoice_no text DEFAULT NULL::text, p_tips jsonb DEFAULT '[]'::jsonb, p_pos_total numeric DEFAULT NULL::numeric, p_pos_unavailable boolean DEFAULT false)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_key text; v_inv text := nullif(trim(coalesce(p_invoice_no, '')), ''); v_other record; b bookings; v_total numeric; v_paid numeric; tip jsonb; v_amt numeric; v_rows record; v_left numeric; v_n int; v_i int; v_share numeric; v_sum numeric; v_w numeric; v_split jsonb; e record;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status = 'Completed' then raise exception 'Already completed'; end if;
  if b.status = 'Service Done' or (b.status = 'In Progress' and public.current_role_name() = 'manager') then null;
  else raise exception 'The technician must finish the service first (status is %)', b.status; end if;
  if exists (select 1 from booking_lines where booking_id = p_booking and status = 'active' and not confirmed) then
    raise exception 'Confirm or reject the extra services the technician reported first';
  end if;
  if b.discount_status = 'pending' then raise exception 'A discount is waiting for manager approval'; end if;
  select total into v_total from public.booking_totals(p_booking);
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  if abs(v_total - v_paid) > 0.004 then
    raise exception 'Payments (%) must equal the total (%)', to_char(v_paid, 'FM999990.00'), to_char(v_total, 'FM999990.00');
  end if;

  -- invoice rules (Patch 23): the POS invoice number and total are required unless the POS is not available
  if p_pos_unavailable then
    v_inv := null; p_pos_total := null;
  else
    if v_inv is null then raise exception 'Enter the invoice number from the POS (or tick that the POS is not available)'; end if;
    v_key := public._invoice_key(v_inv);
    if length(v_key) < 3 or v_key !~ '[0-9]' or v_key ~ '^(.)\1*$' then raise exception 'This does not look like an invoice number'; end if;
    select o.ref, o.customer_name into v_other from bookings o where o.id <> p_booking and o.external_invoice_no is not null and public._invoice_key(o.external_invoice_no) = v_key limit 1;
    if found then raise exception 'Invoice % is already on card % (%). One invoice belongs to one job card.', v_inv, v_other.ref, coalesce(v_other.customer_name, '—'); end if;
    if p_pos_total is null or p_pos_total < 0 then raise exception 'Enter the invoice total from the POS'; end if;
    p_pos_total := round(p_pos_total, 2);
  end if;

  delete from booking_tips where booking_id = p_booking and status = 'owed';
  for tip in select * from jsonb_array_elements(coalesce(p_tips, '[]'::jsonb)) loop
    v_amt := round((tip->>'amount')::numeric, 2);
    if v_amt is null or v_amt <= 0 then continue; end if;
    if coalesce(tip->>'method', '') = 'Cash' or not ((tip->>'method') = any (coalesce((select payment_methods from public.settings where id = 1), array[]::text[]))) then raise exception 'Choose a tip method from the list (cash tips are not recorded)'; end if;
    v_split := tip->'split';
    if v_split is not null and v_split <> 'null'::jsonb and v_split <> '{}'::jsonb then
      select coalesce(sum(value::numeric), 0) into v_sum from jsonb_each_text(v_split);
      if abs(v_sum - v_amt) > 0.004 then raise exception 'The tip split must add up to the tip amount'; end if;
      for e in select key::uuid as tid, value::numeric as amt from jsonb_each_text(v_split) loop
        if e.amt > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, e.tid, tip->>'method', round(e.amt, 2)); end if;
      end loop;
    else
      -- default: in proportion to each technician's adjusted price on this job
      select count(*), coalesce(sum(w), 0) into v_n, v_w from (
        select technician_id, sum(price * qty) as w from booking_lines where booking_id = p_booking and status = 'active' and confirmed group by technician_id) x;
      if v_n = 0 then raise exception 'No technician to give the tip to'; end if;
      v_left := v_amt; v_i := 0;
      for v_rows in select technician_id, sum(price * qty) as w from booking_lines
                     where booking_id = p_booking and status = 'active' and confirmed group by technician_id order by technician_id loop
        v_i := v_i + 1;
        v_share := case when v_i = v_n then v_left when v_w = 0 then round(v_amt / v_n, 2) else round(v_amt * v_rows.w / v_w, 2) end;
        v_left := v_left - v_share;
        if v_share > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, v_rows.technician_id, tip->>'method', v_share); end if;
      end loop;
    end if;
  end loop;

  update bookings set status = 'Completed', completed_at = now(), external_invoice_no = v_inv, pos_total = p_pos_total, invoice_pending = coalesce(p_pos_unavailable, false)
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'completed', jsonb_build_object('total', v_total, 'invoice', v_inv, 'pos_total', p_pos_total, 'invoice_pending', coalesce(p_pos_unavailable, false)));
  return b;
end $function$;

revoke execute on function public.complete_booking(uuid, text, jsonb, numeric, boolean) from public, anon;
grant execute on function public.complete_booking(uuid, text, jsonb, numeric, boolean) to authenticated;

insert into public.patch_log (patch, name) values (27, 'Rejected extras do not block completion') on conflict (patch) do nothing;

-- ===== patch_28_price_below_start.sql =====
-- Patch 28: the final price of a "from" service may be below the starting price (a reason is always required when it differs)
CREATE OR REPLACE FUNCTION public.set_line_price(p_line uuid, p_price numeric, p_reason text DEFAULT NULL::text)
 RETURNS booking_lines
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare l booking_lines; b bookings; v_old numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  if not found then raise exception 'Service not found'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['Confirmed','Arrived','In Progress','Service Done']);
  if l.status <> 'active' then raise exception 'This service is cancelled'; end if;
  if l.price_type <> 'from' or l.combo_id is not null then raise exception 'This service has a fixed price'; end if;
  if p_price is null or p_price <= 0 then raise exception 'Enter the final price'; end if;
  p_price := round(p_price, 2);
  if p_price <> l.list_price and coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the price change'; end if;
  v_old := l.price;
  update booking_lines set price = p_price, price_confirmed = true, price_reason = nullif(trim(p_reason), ''),
         price_changed_by = auth.uid(), price_changed_at = now()
   where id = p_line returning * into l;
  perform public._discount_recheck(l.booking_id);
  perform public._event(l.booking_id, 'price_set', jsonb_build_object('service', l.name, 'from', v_old, 'to', p_price, 'base', l.list_price, 'reason', p_reason));
  return l;
end $function$;

CREATE OR REPLACE FUNCTION public.propose_price(p_line uuid, p_price numeric, p_reason text DEFAULT NULL::text)
 RETURNS booking_lines
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare l booking_lines; b bookings;
begin
  if public.current_role_name() is distinct from 'technician' then raise exception 'Only the technician who did the service proposes the price' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  if not found or l.technician_id is distinct from public.current_tech_id() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['In Progress','Service Done']);
  if l.status <> 'active' then raise exception 'This service is cancelled'; end if;
  if l.price_type <> 'from' or l.combo_id is not null then raise exception 'This service has a fixed price'; end if;
  if l.price_confirmed then raise exception 'Reception has already confirmed the final price'; end if;
  if p_price is null or p_price <= 0 then raise exception 'Enter the final price'; end if;
  p_price := round(p_price, 2);
  if p_price <> l.list_price and coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the price change'; end if;
  update booking_lines set proposed_price = p_price, proposed_reason = nullif(left(trim(coalesce(p_reason, '')), 80), ''), proposed_at = now()
   where id = p_line returning * into l;
  perform public._event(l.booking_id, 'price_proposed', jsonb_build_object('service', l.name, 'proposed', p_price, 'base', l.list_price, 'reason', p_reason));
  return l;
end $function$;

revoke execute on function public.set_line_price(uuid, numeric, text), public.propose_price(uuid, numeric, text) from public, anon;
grant execute on function public.set_line_price(uuid, numeric, text), public.propose_price(uuid, numeric, text) to authenticated;

insert into public.patch_log (patch, name) values (28, 'Final price may be below starting price') on conflict (patch) do nothing;

-- ===== patch_29_extras_before_done.sql =====
-- Patch 29: extras can only be added while the technician's part is still running; afterwards it is a new booking
CREATE OR REPLACE FUNCTION public.add_line(p_booking uuid, p_service uuid, p_qty integer DEFAULT 1, p_tech uuid DEFAULT NULL::uuid, p_reason text DEFAULT NULL::text)
 RETURNS booking_lines
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_role text := public.current_role_name(); b bookings; s services; v_tech uuid; v_price numeric; v_line booking_lines; v_conf boolean;
begin
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if v_role = 'technician' and exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then
    perform public._lock_check(b, array['In Progress','Service Done']);
    v_tech := public.current_tech_id(); v_conf := false;                 -- always needs confirming
  elsif v_role = 'manager' then
    if b.status in ('Confirmed','Arrived') then raise exception 'The technician has not started yet. Use Edit booking to change the services.'; end if;
    perform public._lock_check(b, array['In Progress','Service Done']);
    if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for adding this service on the technician''s behalf'; end if;
    v_tech := p_tech; v_conf := true;
  elsif v_role = 'reception' then
    raise exception 'Extra services are added by the technician, and you confirm them here. Ask the technician to add it (or ask a manager).' using errcode = '42501';
  else raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_tech is null then raise exception 'Choose the technician who did the service'; end if;
  -- once the technician's part is done (or the card is Service Done) anything more is a NEW booking: the technician may have another customer next
  if b.status <> 'In Progress'
     or (exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech and l.status = 'active')
         and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech and l.status = 'active' and l.tech_done_at is null)) then
    raise exception 'This service is already done. Book the extra as a new booking (Book another service on the job card), so the technician''s next customer is not affected.';
  end if;
  select * into s from services where id = p_service and active;
  if not found then raise exception 'Service not available'; end if;
  v_price := case when b.location = 'HS' then s.price_hs else s.price_is end;
  if v_price is null then raise exception '% is not offered for this type of booking (salon or home)', s.name; end if;
  if not exists (select 1 from technician_services ts where ts.technician_id = v_tech and ts.service_id = s.id) then
    raise exception 'That technician is not set up for %', s.name;
  end if;
  p_qty := greatest(coalesce(p_qty, 1), 1);
  insert into booking_lines (booking_id, group_no, service_id, code, name, duration_mins, list_price, price, qty,
                             technician_id, start_at, end_at, kind, reported_by, confirmed)
  values (p_booking, coalesce((select max(group_no) from booking_lines where booking_id = p_booking), 0) + 1, s.id, s.code, s.name,
          s.duration_mins, v_price, v_price, p_qty, v_tech, b.end_at, b.end_at + make_interval(mins => s.duration_mins * p_qty),
          'additional', case when v_role = 'manager' then 'manager' else 'technician' end, v_conf)
  returning * into v_line;
  if v_conf then perform public._discount_recheck(p_booking); end if;
  perform public._event(p_booking, 'line_added', jsonb_build_object('service', s.name, 'qty', p_qty, 'confirmed', v_conf, 'by', v_role)
                                                   || case when v_role = 'manager' then jsonb_build_object('reason', trim(p_reason)) else '{}'::jsonb end);
  if v_role = 'manager' then
    perform public._audit('jobs', 'extra added by manager', jsonb_build_object('item', b.ref, 'service', s.name, 'reason', trim(p_reason)));
  end if;
  return v_line;
end $function$;

revoke execute on function public.add_line(uuid, uuid, integer, uuid, text) from public, anon;
grant execute on function public.add_line(uuid, uuid, integer, uuid, text) to authenticated;

insert into public.patch_log (patch, name) values (29, 'Extras only before technician done') on conflict (patch) do nothing;

-- ===== patch_30_invoicing.sql =====
-- Patch 30: invoicing. The system issues numbered tax invoices and credit notes (frozen snapshots, never edited).
-- Also revokes sign-out access to internal helper functions.

alter table public.settings add column if not exists salon_address text not null default 'Khalifa City, Abu Dhabi, United Arab Emirates';

create table if not exists public.invoice_counters (
  kind text not null, year int not null, last int not null default 0, primary key (kind, year)
);
alter table public.invoice_counters enable row level security;

create table if not exists public.invoices (
  id          uuid primary key default gen_random_uuid(),
  number      text not null unique,
  kind        text not null check (kind in ('invoice', 'credit_note')),
  booking_id  uuid not null references public.bookings(id),
  original_id uuid references public.invoices(id),
  credited_by uuid references public.invoices(id),
  issued_at   timestamptz not null default now(),
  issued_by   uuid,
  reason      text,
  total       numeric not null,
  data        jsonb not null
);
create index if not exists invoices_booking_idx on public.invoices (booking_id);
create unique index if not exists invoices_one_current on public.invoices (booking_id) where kind = 'invoice' and credited_by is null;
alter table public.invoices enable row level security;
drop policy if exists "front desk and owner read invoices" on public.invoices;
create policy "front desk and owner read invoices" on public.invoices for select to authenticated
  using (public.is_front_desk() or public.current_role_name() = 'owner');
grant select on public.invoices to authenticated;

-- an issued document is never edited or deleted; the only change allowed is marking an invoice as credited
create or replace function public._invoices_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'An issued invoice or credit note cannot be deleted'; end if;
  if (to_jsonb(new) - 'credited_by') is distinct from (to_jsonb(old) - 'credited_by') or old.credited_by is not null then
    raise exception 'An issued invoice or credit note cannot be changed';
  end if;
  return new;
end $$;
drop trigger if exists trg_invoices_immutable on public.invoices;
create trigger trg_invoices_immutable before update or delete on public.invoices for each row execute function public._invoices_immutable();

create or replace function public._next_doc_no(p_kind text) returns text language plpgsql security definer set search_path = public as $$
declare v_year int := extract(year from (now() at time zone 'Asia/Dubai'))::int; v_n int;
begin
  insert into invoice_counters (kind, year, last) values (p_kind, v_year, 1)
  on conflict (kind, year) do update set last = invoice_counters.last + 1 returning last into v_n;
  return case when p_kind = 'invoice' then 'PC-INV-' else 'PC-CN-' end || v_year || '-' || lpad(v_n::text, 6, '0');
end $$;

create or replace function public._insert_doc(p_kind text, b bookings, p_original uuid, p_reason text, p_data jsonb, p_total numeric)
returns invoices language plpgsql security definer set search_path = public as $$
declare d invoices;
begin
  insert into invoices (number, kind, booking_id, original_id, issued_by, reason, total, data)
  values (public._next_doc_no(p_kind), p_kind, b.id, p_original, auth.uid(), p_reason, p_total, p_data)
  returning * into d;
  return d;
end $$;

-- the frozen content of an invoice: seller, customer, lines (discount and VAT per line), totals, payments
create or replace function public._invoice_snapshot(p_booking uuid, p_name text, p_company text, p_trn text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare b bookings; s settings; t record; l record; v_lines jsonb := '[]'::jsonb; v_n int; v_i int := 0; v_disc_left numeric; v_vat_left numeric;
        v_gross numeric; v_d numeric; v_tx numeric; v_v numeric; v_sub numeric;
begin
  select * into b from bookings where id = p_booking;
  select * into s from settings where id = 1;
  select * into t from public.booking_totals(p_booking);
  select count(*) into v_n from booking_lines where booking_id = p_booking and status = 'active' and confirmed;
  v_disc_left := t.discount; v_vat_left := t.vat; v_sub := t.subtotal;
  for l in select * from booking_lines where booking_id = p_booking and status = 'active' and confirmed order by group_no, start_at, id loop
    v_i := v_i + 1; v_gross := round(l.price * l.qty, 2);
    v_d := case when v_i = v_n then v_disc_left when v_sub = 0 then 0 else round(v_gross / v_sub * t.discount, 2) end;
    v_tx := v_gross - v_d;
    v_v := case when v_i = v_n then v_vat_left else round(v_tx * b.vat_rate, 2) end;
    v_disc_left := v_disc_left - v_d; v_vat_left := v_vat_left - v_v;
    v_lines := v_lines || jsonb_build_object('description', l.name, 'qty', l.qty, 'unit_price', l.price, 'gross', v_gross, 'discount', v_d, 'taxable', v_tx, 'vat_rate', b.vat_rate, 'vat', v_v, 'total', v_tx + v_v);
  end loop;
  return jsonb_build_object(
    'type', 'invoice',
    'seller', jsonb_build_object('name', s.salon_name, 'trn', s.trn, 'address', s.salon_address),
    'customer', b.customer_name,
    'bill_to', jsonb_build_object('name', coalesce(nullif(trim(p_company), ''), nullif(trim(p_name), ''), b.customer_name), 'company', nullif(trim(p_company), ''), 'trn', nullif(trim(p_trn), '')),
    'job_ref', b.ref,
    'supply_date', ((coalesce(b.done_at, now())) at time zone 'Asia/Dubai')::date,
    'issue_date', (now() at time zone 'Asia/Dubai')::date,
    'vat_rate', b.vat_rate,
    'lines', v_lines,
    'totals', jsonb_build_object('subtotal', t.subtotal, 'discount', t.discount, 'taxable', t.subtotal - t.discount, 'vat', t.vat, 'total', t.total),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('method', method, 'amount', amount) order by created_at) from booking_payments where booking_id = p_booking), '[]'::jsonb));
end $$;

-- same money, lines and customer details (dates and payments are ignored)
create or replace function public._invoice_same(a jsonb, b jsonb) returns boolean language sql immutable as $$
  select (a->'lines') = (b->'lines') and (a->'totals') = (b->'totals') and (a->'bill_to') = (b->'bill_to')
$$;

create or replace function public._neg(p_lines jsonb) returns jsonb language sql immutable as $$
  select coalesce(jsonb_agg(
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(e, '{gross}', to_jsonb(-(e->>'gross')::numeric)), '{discount}', to_jsonb(-(e->>'discount')::numeric)),
      '{taxable}', to_jsonb(-(e->>'taxable')::numeric)), '{vat}', to_jsonb(-(e->>'vat')::numeric)), '{total}', to_jsonb(-(e->>'total')::numeric)) order by ord), '[]'::jsonb)
  from jsonb_array_elements(p_lines) with ordinality as x(e, ord)
$$;

-- full credit note that cancels an invoice
create or replace function public._issue_credit_note(p_inv invoices, p_reason text, p_amount numeric)
returns invoices language plpgsql security definer set search_path = public as $$
declare b bookings; cn invoices; d jsonb := p_inv.data; v_tot jsonb;
begin
  select * into b from bookings where id = p_inv.booking_id;
  v_tot := jsonb_build_object('subtotal', -(d->'totals'->>'subtotal')::numeric, 'discount', -(d->'totals'->>'discount')::numeric,
                              'taxable', -(d->'totals'->>'taxable')::numeric, 'vat', -(d->'totals'->>'vat')::numeric, 'total', -(d->'totals'->>'total')::numeric);
  d := d || jsonb_build_object('type', 'credit_note', 'original_number', p_inv.number, 'original_date', p_inv.issued_at at time zone 'Asia/Dubai',
                               'reason', p_reason, 'issue_date', (now() at time zone 'Asia/Dubai')::date,
                               'lines', public._neg(d->'lines'), 'totals', v_tot, 'payments', '[]'::jsonb);
  cn := public._insert_doc('credit_note', b, p_inv.id, p_reason, d, -p_inv.total);
  update invoices set credited_by = cn.id where id = p_inv.id;
  return cn;
end $$;

-- credit note for an approved refund: full refund cancels the invoice, a partial refund issues a credit note for that amount only
create or replace function public._credit_for_refund(r booking_refunds) returns void language plpgsql security definer set search_path = public as $$
declare v_inv invoices; b bookings; d jsonb; v_tx numeric; v_vat numeric; v_rate numeric; v_reason text := 'Refund: ' || coalesce(r.reason, '');
begin
  select * into v_inv from invoices where booking_id = r.booking_id and kind = 'invoice' and credited_by is null order by issued_at desc limit 1;
  if not found then return; end if;                                 -- old job cards completed before invoicing have no invoice
  if r.amount >= v_inv.total - 0.004 then
    perform public._issue_credit_note(v_inv, v_reason, r.amount);
  else
    select * into b from bookings where id = r.booking_id;
    v_rate := coalesce((v_inv.data->>'vat_rate')::numeric, 0);
    v_tx := round(r.amount / (1 + v_rate), 2); v_vat := r.amount - v_tx;
    d := v_inv.data || jsonb_build_object('type', 'credit_note', 'original_number', v_inv.number, 'original_date', v_inv.issued_at at time zone 'Asia/Dubai',
          'reason', v_reason, 'issue_date', (now() at time zone 'Asia/Dubai')::date, 'payments', '[]'::jsonb,
          'lines', jsonb_build_array(jsonb_build_object('description', 'Refund / price adjustment', 'qty', 1, 'unit_price', -v_tx, 'gross', -v_tx, 'discount', 0, 'taxable', -v_tx, 'vat_rate', v_rate, 'vat', -v_vat, 'total', -r.amount)),
          'totals', jsonb_build_object('subtotal', -v_tx, 'discount', 0, 'taxable', -v_tx, 'vat', -v_vat, 'total', -r.amount));
    perform public._insert_doc('credit_note', b, v_inv.id, v_reason, d, -r.amount);
  end if;
end $$;

drop function if exists public.complete_booking(uuid, text, jsonb, numeric, boolean);

CREATE OR REPLACE FUNCTION public.complete_booking(p_booking uuid, p_tips jsonb DEFAULT '[]'::jsonb, p_bill_to_name text DEFAULT NULL::text, p_bill_to_company text DEFAULT NULL::text, p_bill_to_trn text DEFAULT NULL::text)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_key text; v_inv text; v_cur invoices; v_snap jsonb; v_newdoc invoices; v_cn invoices; v_trn text; v_btrn text := nullif(regexp_replace(coalesce(p_bill_to_trn, ''), '\s', '', 'g'), ''); v_other record; b bookings; v_total numeric; v_paid numeric; tip jsonb; v_amt numeric; v_rows record; v_left numeric; v_n int; v_i int; v_share numeric; v_sum numeric; v_w numeric; v_split jsonb; e record;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status = 'Completed' then raise exception 'Already completed'; end if;
  if b.status = 'Service Done' or (b.status = 'In Progress' and public.current_role_name() = 'manager') then null;
  else raise exception 'The technician must finish the service first (status is %)', b.status; end if;
  if exists (select 1 from booking_lines where booking_id = p_booking and status = 'active' and not confirmed) then
    raise exception 'Confirm or reject the extra services the technician reported first';
  end if;
  if b.discount_status = 'pending' then raise exception 'A discount is waiting for manager approval'; end if;
  select total into v_total from public.booking_totals(p_booking);
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  if abs(v_total - v_paid) > 0.004 then
    raise exception 'Payments (%) must equal the total (%)', to_char(v_paid, 'FM999990.00'), to_char(v_total, 'FM999990.00');
  end if;

  -- invoicing (Patch 30): the system issues the tax invoice
  select nullif(trim(trn), '') into v_trn from public.settings where id = 1;
  if v_trn is null then raise exception 'The salon TRN is not set. A manager must enter it in Setup (Salon) before invoices can be issued'; end if;
  if v_btrn is not null and v_btrn !~ '^[0-9]{15}$' then raise exception 'The customer TRN must be 15 digits'; end if;

  delete from booking_tips where booking_id = p_booking and status = 'owed';
  for tip in select * from jsonb_array_elements(coalesce(p_tips, '[]'::jsonb)) loop
    v_amt := round((tip->>'amount')::numeric, 2);
    if v_amt is null or v_amt <= 0 then continue; end if;
    if coalesce(tip->>'method', '') = 'Cash' or not ((tip->>'method') = any (coalesce((select payment_methods from public.settings where id = 1), array[]::text[]))) then raise exception 'Choose a tip method from the list (cash tips are not recorded)'; end if;
    v_split := tip->'split';
    if v_split is not null and v_split <> 'null'::jsonb and v_split <> '{}'::jsonb then
      select coalesce(sum(value::numeric), 0) into v_sum from jsonb_each_text(v_split);
      if abs(v_sum - v_amt) > 0.004 then raise exception 'The tip split must add up to the tip amount'; end if;
      for e in select key::uuid as tid, value::numeric as amt from jsonb_each_text(v_split) loop
        if e.amt > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, e.tid, tip->>'method', round(e.amt, 2)); end if;
      end loop;
    else
      -- default: in proportion to each technician's adjusted price on this job
      select count(*), coalesce(sum(w), 0) into v_n, v_w from (
        select technician_id, sum(price * qty) as w from booking_lines where booking_id = p_booking and status = 'active' and confirmed group by technician_id) x;
      if v_n = 0 then raise exception 'No technician to give the tip to'; end if;
      v_left := v_amt; v_i := 0;
      for v_rows in select technician_id, sum(price * qty) as w from booking_lines
                     where booking_id = p_booking and status = 'active' and confirmed group by technician_id order by technician_id loop
        v_i := v_i + 1;
        v_share := case when v_i = v_n then v_left when v_w = 0 then round(v_amt / v_n, 2) else round(v_amt * v_rows.w / v_w, 2) end;
        v_left := v_left - v_share;
        if v_share > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, v_rows.technician_id, tip->>'method', v_share); end if;
      end loop;
    end if;
  end loop;

  -- issue the invoice (or keep / replace the one already issued)
  v_snap := public._invoice_snapshot(p_booking, p_bill_to_name, p_bill_to_company, v_btrn);
  select * into v_cur from invoices where booking_id = p_booking and kind = 'invoice' and credited_by is null order by issued_at desc limit 1;
  if found and public._invoice_same(v_cur.data, v_snap) then
    v_inv := v_cur.number;                         -- nothing changed: the invoice already issued stays valid
  else
    if found then
      v_cn := public._issue_credit_note(v_cur, 'Amounts changed after the job card was reopened', null);
    end if;
    v_newdoc := public._insert_doc('invoice', b, null, null, v_snap, v_total);
    v_inv := v_newdoc.number;
  end if;

  update bookings set status = 'Completed', completed_at = now(), external_invoice_no = null, pos_total = null, invoice_pending = false
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'completed', jsonb_build_object('total', v_total, 'invoice', v_inv, 'credit_note', v_cn.number));
  return b;
end $function$
;

CREATE OR REPLACE FUNCTION public.decide_refund(p_refund uuid, p_approve boolean, p_note text DEFAULT NULL::text)
 RETURNS booking_refunds
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r booking_refunds;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can decide a refund' using errcode = '42501'; end if;
  select * into r from booking_refunds where id = p_refund for update;
  if not found or r.status <> 'requested' then raise exception 'No pending refund found'; end if;
  if p_approve then
    if r.reverse_tip and exists (select 1 from booking_tips where booking_id = r.booking_id and status = 'paid') then
      raise exception 'The tip was already paid out, so it cannot be reversed here';
    end if;
    update booking_refunds set status = 'approved', decided_by = auth.uid(), decided_at = now(), decision_note = nullif(trim(p_note), '') where id = p_refund returning * into r;
    update bookings set refunded_amount = refunded_amount + r.amount where id = r.booking_id;
    perform public._credit_for_refund(r);
    if r.reverse_tip then delete from booking_tips where booking_id = r.booking_id and status = 'owed'; end if;
  else
    update booking_refunds set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = nullif(trim(p_note), '') where id = p_refund returning * into r;
  end if;
  perform public._event(r.booking_id, case when p_approve then 'refund_approved' else 'refund_rejected' end, jsonb_build_object('amount', r.amount));
  return r;
end $function$;


-- internal helpers are not for signed-out visitors or direct calls
revoke execute on function public._next_doc_no(text), public._insert_doc(text, bookings, uuid, text, jsonb, numeric), public._invoice_snapshot(uuid, text, text, text),
  public._invoice_same(jsonb, jsonb), public._neg(jsonb), public._issue_credit_note(invoices, text, numeric), public._credit_for_refund(booking_refunds) from public, anon, authenticated;
revoke execute on function public.complete_booking(uuid, jsonb, text, text, text), public.decide_refund(uuid, boolean, text) from public, anon;
grant execute on function public.complete_booking(uuid, jsonb, text, text, text), public.decide_refund(uuid, boolean, text) to authenticated;
revoke execute on function public._check_method(), public._invoice_key(text), public._lines_recheck(), public.normalize_phone(text) from public, anon;
grant execute on function public.normalize_phone(text) to authenticated;

insert into public.patch_log (patch, name) values (30, 'Invoicing') on conflict (patch) do nothing;

-- ===== patch_31_dashboard_net_payouts.sql =====
-- Patch 31: dashboard revenue is shown as invoiced; payouts prepared by a manager or the owner need no second sign-off
-- Safe to run more than once.

-- 1. Revenue as invoiced: approved discount always removed, refunded share removed (commission keeps using _tech_revenue and its own setting)
CREATE OR REPLACE FUNCTION public._net_revenue(p_from date, p_to date)
 RETURNS TABLE(day date, technician_id uuid, revenue numeric, jobs integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select (b.completed_at at time zone 'Asia/Dubai')::date as day, l.technician_id,
         round(sum(l.price * l.qty
                   * case when b.discount_status = 'approved' and t.subtotal > 0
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
$function$;
revoke all on function public._net_revenue(date, date) from public, anon;

CREATE OR REPLACE FUNCTION public.dashboard_data(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
        left join (select x.day, sum(x.revenue) as rev from public._net_revenue(p_from, p_to) x where r <> 'technician' or x.technician_id = me group by 1) rv on rv.day = g.day::date), '[]'::jsonb),
    'by_tech', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('name', t.name, 'revenue', z.rev) order by z.rev desc)
        from (select x.technician_id, sum(x.revenue) as rev from public._net_revenue(p_from, p_to) x group by 1) z join technicians t on t.id = z.technician_id), '[]'::jsonb) end,
    'by_service', coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'revenue', q.rev) order by q.rev desc)
        from (select l.name, round(sum(l.price * l.qty
                       * case when b.discount_status = 'approved' and t.subtotal > 0 then greatest(t.subtotal - least(b.discount_amount, t.subtotal), 0) / t.subtotal else 1 end
                       * case when b.refunded_amount > 0 and t.total > 0 then 1 - least(b.refunded_amount / t.total, 1) else 1 end), 2) as rev
                from bookings b join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
                cross join lateral public.booking_totals(b.id) t
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
                 and (r <> 'technician' or l.technician_id = me)
               group by l.name order by 2 desc limit 8) q), '[]'::jsonb),
    'payments', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('method', m.method, 'amount', m.amt) order by m.amt desc)
        from (select p.method, sum(p.amount) as amt from booking_payments p join bookings b on b.id = p.booking_id
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1) m), '[]'::jsonb) end
  ) into res;
  return res;
end $function$;

-- 2. A payout prepared by a manager or the owner is signed off automatically; reception's still needs a manager
CREATE OR REPLACE FUNCTION public.pay_out_tips(p_tech uuid, p_note text DEFAULT NULL::text)
 RETURNS tip_payouts
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_amt numeric; po tip_payouts;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select coalesce(sum(amount), 0) into v_amt from booking_tips where technician_id = p_tech and status = 'owed';
  if v_amt <= 0 then raise exception 'There are no tips owed to this technician'; end if;
  insert into tip_payouts (technician_id, amount, note, signed_by, signed_at)
  values (p_tech, v_amt, nullif(trim(p_note), ''),
          case when public.current_role_name() in ('manager','owner') then auth.uid() end,
          case when public.current_role_name() in ('manager','owner') then now() end) returning * into po;
  update booking_tips set status = 'paid', paid_at = now(), paid_by = auth.uid(), payout_id = po.id
   where technician_id = p_tech and status = 'owed';
  return po;
end $function$;

-- Payouts that a manager or the owner prepared before Patch 31 are signed off now (new ones are signed automatically)
update public.tip_payouts po set signed_by = po.created_by, signed_at = now()
 where po.signed_at is null
   and exists (select 1 from public.profiles p where p.user_id = po.created_by and p.role in ('manager', 'owner'));

insert into public.patch_log (patch, name) values (31, 'Dashboard revenue as invoiced, manager payouts') on conflict (patch) do nothing;

notify pgrst, 'reload schema';

-- ===== patch_32_dashboard_today.sql =====
-- Patch 32: revenue by technician against target, and an hourly view for the dashboard Today button
-- Safe to run more than once. Needs patch 31.

CREATE OR REPLACE FUNCTION public.dashboard_data(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
        left join (select x.day, sum(x.revenue) as rev from public._net_revenue(p_from, p_to) x where r <> 'technician' or x.technician_id = me group by 1) rv on rv.day = g.day::date), '[]'::jsonb),
    'by_tech', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'revenue', q.rev, 'target', q.target) order by q.rev desc, q.name)
        from (select t.name, coalesce(z.rev, 0) as rev,
                     coalesce((select sum(coalesce(ru.daily_quota, 0))
                                 from generate_series(p_from, p_to, interval '1 day') g(d)
                                 left join lateral (select c.daily_quota from commission_rules c
                                                     where (c.technician_id = t.id or c.technician_id is null) and c.effective_from <= g.d::date
                                                     order by (c.technician_id is not null) desc, c.effective_from desc limit 1) ru on true
                                where public.works_on(t.id, g.d::date)), 0) as target
                from technicians t
                left join (select x.technician_id, sum(x.revenue) as rev from public._net_revenue(p_from, p_to) x group by 1) z on z.technician_id = t.id
               where t.active or z.rev > 0) q
       where q.rev > 0 or q.target > 0), '[]'::jsonb) end,
    'by_service', coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'revenue', q.rev) order by q.rev desc)
        from (select l.name, round(sum(l.price * l.qty
                       * case when b.discount_status = 'approved' and t.subtotal > 0 then greatest(t.subtotal - least(b.discount_amount, t.subtotal), 0) / t.subtotal else 1 end
                       * case when b.refunded_amount > 0 and t.total > 0 then 1 - least(b.refunded_amount / t.total, 1) else 1 end), 2) as rev
                from bookings b join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
                cross join lateral public.booking_totals(b.id) t
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
                 and (r <> 'technician' or l.technician_id = me)
               group by l.name order by 2 desc limit 8) q), '[]'::jsonb),
    'payments', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('method', m.method, 'amount', m.amt) order by m.amt desc)
        from (select p.method, sum(p.amount) as amt from booking_payments p join bookings b on b.id = p.booking_id
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1) m), '[]'::jsonb) end
  ) into res;
  return res;
end $function$;

-- Revenue by hour (before VAT, as invoiced) for one day and for the same weekday a week earlier
create or replace function public.dashboard_hourly(p_day date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); me uuid := public.current_tech_id();
begin
  if r = 'technician' and me is null then return '{}'::jsonb; end if;
  return (
    select jsonb_build_object(
      'today', coalesce(jsonb_agg(jsonb_build_object('hour', h.hr, 'revenue', h.cur) order by h.hr), '[]'::jsonb),
      'previous', coalesce(jsonb_agg(jsonb_build_object('hour', h.hr, 'revenue', h.prev) order by h.hr), '[]'::jsonb))
      from (select g.hr,
                   coalesce(sum(b.net) filter (where b.day = p_day), 0) as cur,
                   coalesce(sum(b.net) filter (where b.day = p_day - 7), 0) as prev
              from generate_series(0, 23) g(hr)
              left join (select (bk.completed_at at time zone 'Asia/Dubai')::date as day,
                                extract(hour from bk.completed_at at time zone 'Asia/Dubai')::int as hr,
                                (t.subtotal - case when bk.discount_status = 'approved' then least(bk.discount_amount, t.subtotal) else 0 end)
                                  * case when bk.refunded_amount > 0 and t.total > 0 then 1 - least(bk.refunded_amount / t.total, 1) else 1 end as net
                           from bookings bk cross join lateral public.booking_totals(bk.id) t
                          where bk.status = 'Completed'
                            and (bk.completed_at at time zone 'Asia/Dubai')::date in (p_day, p_day - 7)
                            and (r <> 'technician' or exists (select 1 from booking_lines l where l.booking_id = bk.id and l.technician_id = me and l.status = 'active'))) b
                     on b.hr = g.hr
             group by g.hr) h);
end $$;
revoke all on function public.dashboard_hourly(date) from public, anon;
grant execute on function public.dashboard_hourly(date) to authenticated;

insert into public.patch_log (patch, name) values (32, 'Dashboard Today view and technician targets') on conflict (patch) do nothing;

notify pgrst, 'reload schema';

-- ===== patch_33_no_reassign_when_completed.sql =====
-- Patch 33: a completed (invoiced) job card cannot have a service reassigned; reopen it first. Safe to run twice.

CREATE OR REPLACE FUNCTION public._reassign_line(p_line uuid, p_tech uuid, p_reason text, p_manager boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare l booking_lines; b bookings; t technicians; v_buffer int; v_hs boolean; v_from text; v_from_name text;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the change'; end if;
  select * into l from booking_lines where id = p_line for update;
  if not found then raise exception 'Service line not found'; end if;
  if l.status <> 'active' then raise exception 'This service line was cancelled'; end if;
  select * into b from bookings where id = l.booking_id for update;
  if b.status in ('Cancelled','No Show') then raise exception 'This booking is % and cannot be changed', b.status; end if;
  if b.status = 'Completed' then raise exception 'This job card is completed and invoiced. Reopen the job card first, then reassign'; end if;
  select name into v_from_name from technicians where id = l.technician_id;
  if b.status in ('In Progress','Service Done') and l.tech_started_at is not null then raise exception '% has already started this service, so it cannot be moved to someone else', coalesce(v_from_name, 'The technician'); end if;
  if l.technician_id = p_tech then raise exception 'That technician already has this service'; end if;
  select * into t from technicians where id = p_tech;
  if not found or not t.active then raise exception 'Technician not available'; end if;
  if not exists (select 1 from technician_services ts where ts.technician_id = p_tech and ts.service_id = l.service_id) then raise exception '% is not set up for %', t.name, l.name; end if;
  if not public.works_on(p_tech, (l.start_at at time zone 'Asia/Dubai')::date) then raise exception '% is not working on that day', t.name; end if;
  v_hs := b.location = 'HS';
  if v_hs and not t.does_home then raise exception '% does not do home service', t.name; end if;
  select name into v_from from technicians where id = l.technician_id;
  select buffer_minutes into v_buffer from settings where id = 1;
  update booking_lines set technician_id = p_tech where id = p_line;
  begin
    delete from booking_blocks where booking_id = b.id;
    insert into booking_blocks (booking_id, technician_id, block_start, block_end, active)
    select b.id, technician_id,
           min(start_at) - make_interval(mins => case when v_hs then b.travel_mins else 0 end),
           max(end_at) + make_interval(mins => case when v_hs then b.travel_mins else v_buffer end), true
      from booking_lines where booking_id = b.id and status = 'active' group by technician_id;
  exception when exclusion_violation then
    raise exception '% is already booked at that time', t.name;
  end;
  perform public._event(b.id, 'reassigned', jsonb_build_object('service', l.name, 'from', v_from, 'to', t.name, 'reason', trim(p_reason)));
  perform public._audit('jobs', 'reassigned service', jsonb_build_object('item', b.ref, 'service', l.name, 'from', v_from, 'to', t.name, 'reason', trim(p_reason)));
end $function$;

insert into public.patch_log (patch, name) values (33, 'No reassign on completed job cards') on conflict (patch) do nothing;

notify pgrst, 'reload schema';

-- ===== patch_34_split_service.sql =====
-- Patch 34: split one finished service between two technicians (reception or manager, at Service Done). Safe to run twice.
-- The service keeps one price in total. Each technician gets a line with their own share, so revenue and commission count for each.

CREATE OR REPLACE FUNCTION public.split_line(p_line uuid, p_tech uuid, p_price_mine numeric, p_price_other numeric, p_reason text)
 RETURNS booking_lines
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare l booking_lines; n booking_lines; b bookings; t technicians; v_from text; v_hs boolean;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the split'; end if;
  select * into l from booking_lines where id = p_line for update;
  if not found then raise exception 'Service line not found'; end if;
  select * into b from bookings where id = l.booking_id for update;
  if b.status = 'Completed' then raise exception 'This job card is completed and invoiced. Reopen the job card first, then split'; end if;
  if b.status <> 'Service Done' then raise exception 'A service can be split once it is done (this job card is %)', b.status; end if;
  perform public._lock_check(b, array['Service Done']);
  if l.status <> 'active' then raise exception 'This service was cancelled'; end if;
  if not l.confirmed then raise exception 'Confirm this service before splitting it'; end if;
  if l.combo_id is not null then raise exception 'A service that is part of a combo cannot be split'; end if;
  if l.qty <> 1 then raise exception 'Only a single service can be split'; end if;
  if l.technician_id = p_tech then raise exception 'Choose a different technician for the second share'; end if;
  select * into t from technicians where id = p_tech;
  if not found or not t.active then raise exception 'Technician not available'; end if;
  if not exists (select 1 from technician_services ts where ts.technician_id = p_tech and ts.service_id = l.service_id) then raise exception '% is not set up for %', t.name, l.name; end if;
  if not public.works_on(p_tech, (l.start_at at time zone 'Asia/Dubai')::date) then raise exception '% is not working on that day', t.name; end if;
  v_hs := b.location = 'HS';
  if v_hs and not t.does_home then raise exception '% does not do home service', t.name; end if;
  if p_price_mine is null or p_price_other is null or p_price_mine <= 0 or p_price_other <= 0 then raise exception 'Both shares must be more than zero'; end if;
  p_price_mine := round(p_price_mine, 2); p_price_other := round(p_price_other, 2);
  if abs((p_price_mine + p_price_other) - l.price) > 0.004 then
    raise exception 'The two shares must add up to the service price (AED %). They add up to AED %', l.price, p_price_mine + p_price_other;
  end if;
  select name into v_from from technicians where id = l.technician_id;

  n := l;
  n.id := gen_random_uuid();
  n.technician_id := p_tech;
  n.price := p_price_other;
  n.price_confirmed := true;
  n.price_reason := 'Split with ' || coalesce(v_from, 'the other technician');
  n.price_changed_by := auth.uid(); n.price_changed_at := now();
  n.proposed_price := null; n.proposed_reason := null; n.proposed_at := null;
  n.created_at := now();
  insert into booking_lines select (n).*;
  -- a trigger marks every new "from" line as 'final price not set'. Both shares are agreed prices.
  update booking_lines set price_confirmed = true, price_reason = n.price_reason, price_changed_by = auth.uid(), price_changed_at = now() where id = n.id returning * into n;

  update booking_lines set price = p_price_mine, price_confirmed = true, price_reason = 'Split with ' || t.name,
         price_changed_by = auth.uid(), price_changed_at = now(), proposed_price = null, proposed_reason = null, proposed_at = null
   where id = l.id;
  perform public._event(b.id, 'line_split', jsonb_build_object('service', l.name, 'from', v_from, 'with', t.name, 'total', l.price,
         'share_from', p_price_mine, 'share_with', p_price_other, 'reason', trim(p_reason)));
  perform public._audit('jobs', 'split service', jsonb_build_object('item', b.ref, 'service', l.name, 'technicians', v_from || ' ' || p_price_mine || ' / ' || t.name || ' ' || p_price_other, 'reason', trim(p_reason)));
  return n;
end $function$;

revoke execute on function public.split_line(uuid, uuid, numeric, numeric, text) from public, anon;
grant execute on function public.split_line(uuid, uuid, numeric, numeric, text) to authenticated;

insert into public.patch_log (patch, name) values (34, 'Split a service between two technicians') on conflict (patch) do nothing;

notify pgrst, 'reload schema';

-- ===== patch_35_notifications.sql =====
-- Patch 35: notifications (in-app bell + phone push). Safe to run twice.
-- Who gets what:
--   manager:   discount waiting, refund waiting, tips payout waiting for sign-off
--   reception: extra reported, price proposed, customer ready to pay, technician note
--   reception + manager: the day is not closed 30 minutes after closing time
-- The person who did the action is never notified about it.

create table if not exists public.notifications (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  tag         text not null,
  title       text not null,
  body        text,
  link        text,
  booking_id  uuid,
  dedupe_key  text,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc);
create unique index if not exists notifications_dedupe_idx on public.notifications (user_id, dedupe_key) where dedupe_key is not null;
alter table public.notifications enable row level security;
drop policy if exists "own notifications" on public.notifications;
create policy "own notifications" on public.notifications for select to authenticated using (user_id = auth.uid());
revoke all on public.notifications from anon, authenticated;
grant select on public.notifications to authenticated;

create table if not exists public.push_subscriptions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  endpoint   text not null unique,
  p256dh     text not null,
  auth       text not null,
  label      text,
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
drop policy if exists "own push subscriptions" on public.push_subscriptions;
create policy "own push subscriptions" on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
revoke all on public.push_subscriptions from anon, authenticated;
grant select on public.push_subscriptions to authenticated;

-- where to send the push (filled in once by the owner, never in the repository)
create table if not exists public.push_config (
  id     int primary key default 1 check (id = 1),
  url    text,
  secret text
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;

do $$ begin alter publication supabase_realtime add table public.notifications; exception when others then null; end $$;

-- ---------- creating notifications ----------
drop function if exists public._notify(text[], text, text, text, text, uuid, text);
create or replace function public._notify(p_roles text[], p_tag text, p_title text, p_body text, p_link text, p_booking uuid default null, p_key text default null, p_skip_actor boolean default true)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into notifications (user_id, tag, title, body, link, booking_id, dedupe_key)
  select p.user_id, p_tag, p_title, p_body, p_link, p_booking, p_key
    from profiles p
   where p.active and p.role = any (p_roles) and (not p_skip_actor or p.user_id is distinct from auth.uid())
  on conflict (user_id, dedupe_key) where dedupe_key is not null do nothing;
end $$;

create or replace function public._who(p_user uuid) returns text language sql stable security definer set search_path = public as
$$ select coalesce(nullif(trim(full_name), ''), initcap(role)) from profiles where user_id = p_user $$;

create or replace function public._tr_notify_discount() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform _notify(array['manager'], 'approve', 'Discount waiting',
    new.ref || ' · ' || new.customer_name || ' · ' || round(coalesce(new.discount_pct, 0) * 100)::text || '%' ||
    case when coalesce(new.discount_reason, '') <> '' then ' · "' || new.discount_reason || '"' else '' end,
    '#/jobcards/' || new.id, new.id);
  return new;
end $$;
drop trigger if exists notify_discount on public.bookings;
create trigger notify_discount after update of discount_status on public.bookings
  for each row when (new.discount_status = 'pending' and old.discount_status is distinct from 'pending') execute function public._tr_notify_discount();

create or replace function public._tr_notify_refund() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  select * into b from bookings where id = new.booking_id;
  perform _notify(array['manager'], 'approve', 'Refund waiting',
    b.ref || ' · ' || b.customer_name || ' · AED ' || to_char(new.amount, 'FM999990.00') || ' · "' || new.reason || '"', '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_refund on public.booking_refunds;
create trigger notify_refund after insert on public.booking_refunds
  for each row when (new.status = 'requested') execute function public._tr_notify_refund();

create or replace function public._tr_notify_payout() returns trigger language plpgsql security definer set search_path = public as $$
declare t text;
begin
  select name into t from technicians where id = new.technician_id;
  perform _notify(array['manager'], 'signoff', 'Tips payout waiting',
    coalesce(t, 'Technician') || ' · AED ' || to_char(new.amount, 'FM999990.00') || ' · prepared by ' || coalesce(_who(new.created_by), 'staff'), '#/team');
  return new;
end $$;
drop trigger if exists notify_payout on public.tip_payouts;
create trigger notify_payout after insert on public.tip_payouts
  for each row when (new.signed_at is null) execute function public._tr_notify_payout();

create or replace function public._tr_notify_extra() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; t text;
begin
  select * into b from bookings where id = new.booking_id; select name into t from technicians where id = new.technician_id;
  perform _notify(array['reception'], 'extra', coalesce(t, 'A technician') || ' reported an extra',
    new.name || ' on ' || b.ref || ' · ' || b.customer_name || case when new.confirmed then '' else ' · needs confirming' end, '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_extra on public.booking_lines;
create trigger notify_extra after insert on public.booking_lines
  for each row when (new.kind = 'additional' and new.reported_by = 'technician') execute function public._tr_notify_extra();

create or replace function public._tr_notify_price() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; t text;
begin
  select * into b from bookings where id = new.booking_id; select name into t from technicians where id = new.technician_id;
  perform _notify(array['reception'], 'price', coalesce(t, 'A technician') || ' proposed a price',
    new.name || ' AED ' || to_char(new.proposed_price, 'FM999990.00') || ' (starting price AED ' || to_char(new.list_price, 'FM999990.00') || ')' ||
    case when coalesce(new.proposed_reason, '') <> '' then ' · "' || new.proposed_reason || '"' else '' end || ' · ' || b.ref, '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_price on public.booking_lines;
create trigger notify_price after update of proposed_price on public.booking_lines
  for each row when (new.proposed_price is not null and new.proposed_price is distinct from old.proposed_price) execute function public._tr_notify_price();

create or replace function public._tr_notify_ready() returns trigger language plpgsql security definer set search_path = public as $$
declare v_total numeric;
begin
  select total into v_total from booking_totals(new.id);
  perform _notify(array['reception'], 'ready', new.customer_name || ' is done',
    'All technicians finished · ' || new.ref || coalesce(' · AED ' || to_char(v_total, 'FM999990.00'), ''), '#/jobcards/' || new.id, new.id);
  return new;
end $$;
drop trigger if exists notify_ready on public.bookings;
create trigger notify_ready after update of status on public.bookings
  for each row when (new.status = 'Service Done' and old.status is distinct from 'Service Done') execute function public._tr_notify_ready();

create or replace function public._tr_notify_note() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  select * into b from bookings where id = new.booking_id;
  perform _notify(array['reception'], 'note', 'Note from ' || new.author_name,
    '"' || left(new.body, 140) || case when length(new.body) > 140 then '…' else '' end || '" · ' || b.ref, '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_note on public.booking_notes;
create trigger notify_note after insert on public.booking_notes
  for each row when (new.author_role = 'technician') execute function public._tr_notify_note();

-- ---------- day reminder + clean-up (runs every 10 minutes by pg_cron, and when the app is open) ----------
create or replace function public.notifications_tick() returns void language plpgsql security definer set search_path = public as $$
declare s settings; d date := (now() at time zone 'Asia/Dubai')::date; due timestamptz;
begin
  select * into s from settings where id = 1;
  due := ((d + s.close_time) at time zone 'Asia/Dubai') + interval '30 minutes';
  if now() >= due and not exists (select 1 from daily_closes where day = d)
     and exists (select 1 from bookings b where (b.start_at at time zone 'Asia/Dubai')::date = d and b.status not in ('Cancelled', 'No Show')) then
    perform _notify(array['reception', 'manager'], 'reminder', 'Day not closed',
      'Today is still open (closing time ' || to_char(s.close_time, 'HH24:MI') || ')', '#/closing', null, 'day:' || d, false);
  end if;
  delete from notifications where created_at < now() - interval '30 days';
end $$;

-- ---------- what the app calls ----------
create or replace function public.notifications_mark_read(p_ids uuid[] default null) returns void
language sql security definer set search_path = public as
$$ update notifications set read_at = now() where user_id = auth.uid() and read_at is null and (p_ids is null or id = any (p_ids)) $$;

create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_label text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not allowed' using errcode = '42501'; end if;
  insert into push_subscriptions (user_id, endpoint, p256dh, auth, label) values (auth.uid(), p_endpoint, p_p256dh, p_auth, left(p_label, 80))
  on conflict (endpoint) do update set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label;
end $$;

create or replace function public.push_unsubscribe(p_endpoint text) returns void
language sql security definer set search_path = public as
$$ delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid() $$;

-- ---------- phone push: ask the send-push function to deliver each new notification ----------
create or replace function public._push_notify() returns trigger language plpgsql security definer set search_path = public as $$
declare c push_config;
begin
  select * into c from push_config where id = 1;
  if c.url is null or c.secret is null then return new; end if;
  if not exists (select 1 from push_subscriptions where user_id = new.user_id) then return new; end if;
  begin
    perform net.http_post(url := c.url, headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', c.secret),
                          body := jsonb_build_object('notification_id', new.id));
  exception when others then null;
  end;
  return new;
end $$;
drop trigger if exists push_notify on public.notifications;
create trigger push_notify after insert on public.notifications for each row execute function public._push_notify();

do $$ begin create extension if not exists pg_net; exception when others then raise notice 'pg_net not available: %', sqlerrm; end $$;
do $$ begin
  create extension if not exists pg_cron;
  perform cron.schedule('notifications-tick', '*/10 * * * *', 'select public.notifications_tick()');
exception when others then raise notice 'pg_cron not available (the app still runs the reminder while it is open): %', sqlerrm;
end $$;

revoke execute on function public._notify(text[], text, text, text, text, uuid, text, boolean), public._who(uuid), public._push_notify(),
  public._tr_notify_discount(), public._tr_notify_refund(), public._tr_notify_payout(), public._tr_notify_extra(),
  public._tr_notify_price(), public._tr_notify_ready(), public._tr_notify_note() from public, anon, authenticated;
revoke execute on function public.notifications_tick(), public.notifications_mark_read(uuid[]), public.push_subscribe(text, text, text, text), public.push_unsubscribe(text) from public, anon;
grant execute on function public.notifications_tick(), public.notifications_mark_read(uuid[]), public.push_subscribe(text, text, text, text), public.push_unsubscribe(text) to authenticated;

insert into public.patch_log (patch, name) values (35, 'Notifications (bell and phone push)') on conflict (patch) do nothing;
notify pgrst, 'reload schema';

-- ===== patch_36_technician_notifications.sql =====
-- Patch 36: technicians are told what happened to their own work.
--   their extra confirmed or rejected (with the reason), a service cancelled,
--   their proposed price accepted or changed, a service moved to or away from them, a service split with them.
-- Needs Patch 35. Safe to run twice.

create or replace function public._notify_tech(p_tech uuid, p_tag text, p_title text, p_body text, p_booking uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_tech is null then return; end if;
  insert into notifications (user_id, tag, title, body, link, booking_id)
  select p.user_id, p_tag, p_title, p_body, '#/jobcards/' || p_booking, p_booking
    from profiles p where p.active and p.role = 'technician' and p.technician_id = p_tech and p.user_id is distinct from auth.uid();
end $$;

create or replace function public._tr_tech_line() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; t text; m text;
begin
  select * into b from bookings where id = new.booking_id;
  m := ' · ' || b.ref || ' · ' || b.customer_name;
  -- extra confirmed
  if new.kind = 'additional' and new.reported_by = 'technician' and new.confirmed and not old.confirmed and new.status = 'active' then
    perform _notify_tech(new.technician_id, 'extra', 'Your extra was confirmed', new.name || m, new.booking_id);
  end if;
  -- extra rejected / service cancelled
  if old.status = 'active' and new.status = 'cancelled' then
    if new.kind = 'additional' and new.reported_by = 'technician' and not old.confirmed then
      perform _notify_tech(new.technician_id, 'extra', 'Your extra was rejected', new.name || coalesce(' · "' || new.cancel_reason || '"', '') || m, new.booking_id);
    else
      perform _notify_tech(new.technician_id, 'extra', 'A service was cancelled', new.name || coalesce(' · "' || new.cancel_reason || '"', '') || m, new.booking_id);
    end if;
  end if;
  -- proposed price answered
  if old.proposed_price is not null and new.price_confirmed and not old.price_confirmed and new.status = 'active' then
    if new.price = old.proposed_price then
      perform _notify_tech(new.technician_id, 'price', 'Your price was accepted', new.name || ' AED ' || to_char(new.price, 'FM999990.00') || m, new.booking_id);
    else
      perform _notify_tech(new.technician_id, 'price', 'Your price was changed', new.name || ': you proposed AED ' || to_char(old.proposed_price, 'FM999990.00') ||
        ', set to AED ' || to_char(new.price, 'FM999990.00') || m, new.booking_id);
    end if;
  end if;
  -- moved between technicians
  if new.technician_id is distinct from old.technician_id and new.status = 'active' then
    perform _notify_tech(new.technician_id, 'assign', 'A service was assigned to you', new.name || ' · ' || to_char(new.start_at at time zone 'Asia/Dubai', 'HH24:MI') || m, new.booking_id);
    perform _notify_tech(old.technician_id, 'assign', 'A service was moved away from you', new.name || m, new.booking_id);
  end if;
  return new;
end $$;
drop trigger if exists notify_tech_line on public.booking_lines;
create trigger notify_tech_line after update on public.booking_lines for each row execute function public._tr_tech_line();

create or replace function public._tr_tech_split() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; a uuid; z uuid;
begin
  select * into b from bookings where id = new.booking_id;
  select id into a from technicians where name = new.detail->>'from' limit 1;
  select id into z from technicians where name = new.detail->>'with' limit 1;
  perform _notify_tech(a, 'assign', 'A service was split', (new.detail->>'service') || ' shared with ' || (new.detail->>'with') || ' · ' || b.ref || ' · ' || b.customer_name, b.id);
  perform _notify_tech(z, 'assign', 'A service was split with you', (new.detail->>'service') || ' shared with ' || (new.detail->>'from') || ' · ' || b.ref || ' · ' || b.customer_name, b.id);
  return new;
end $$;
drop trigger if exists notify_tech_split on public.booking_events;
create trigger notify_tech_split after insert on public.booking_events for each row when (new.kind = 'line_split') execute function public._tr_tech_split();

revoke execute on function public._notify_tech(uuid, text, text, text, uuid), public._tr_tech_line(), public._tr_tech_split() from public, anon, authenticated;
insert into public.patch_log (patch, name) values (36, 'Technician notifications') on conflict (patch) do nothing;
notify pgrst, 'reload schema';

-- ===== patch_37_booking_rules.sql =====
-- Patch 37: the database itself now refuses bookings the screen should never allow.
--   * a start time outside opening hours, or a booking that would end after closing time (salon bookings)
--   * a closed weekday (Setup -> closed weekdays)
--   * a day that has already passed (a manager may still record one)
--   * a mobile number that is not 9 to 15 digits
--   * a service with no technician chosen (friendly message instead of a database error)
-- Existing bookings are not touched; the rules apply when a booking is created or its time is changed. Safe to run twice.

create or replace function public._tr_booking_time() returns trigger language plpgsql security definer set search_path = public as $$
declare s settings; d date; t_start time; t_end time; today date := (now() at time zone 'Asia/Dubai')::date;
begin
  if tg_op = 'UPDATE' and new.start_at = old.start_at and new.end_at = old.end_at then return new; end if;
  -- only a booking that has not started yet (an extra added during the visit may run past closing time)
  if new.status <> 'Confirmed' then return new; end if;
  select * into s from settings where id = 1;
  d := (new.start_at at time zone 'Asia/Dubai')::date;
  t_start := (new.start_at at time zone 'Asia/Dubai')::time;
  if extract(dow from d)::int = any (coalesce(s.closed_weekdays, '{}')) then
    raise exception 'The salon is closed on that day';
  end if;
  if d < today and coalesce(public.current_role_name(), '') <> 'manager' then
    raise exception 'That day has already passed. Ask a manager to record it';
  end if;
  if t_start < s.open_time or t_start >= s.close_time then
    raise exception 'That time is outside opening hours (% to %)', to_char(s.open_time, 'HH24:MI'), to_char(s.close_time, 'HH24:MI');
  end if;
  if new.location = 'IS' and new.end_at > new.start_at + interval '1 minute' then
    t_end := (new.end_at at time zone 'Asia/Dubai')::time;
    if (new.end_at at time zone 'Asia/Dubai')::date = d and t_end > s.close_time then
      raise exception 'The services would end at %, after closing time (%)', to_char(t_end, 'HH24:MI'), to_char(s.close_time, 'HH24:MI');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists booking_time_rules on public.bookings;
create trigger booking_time_rules before insert or update of start_at, end_at on public.bookings
  for each row execute function public._tr_booking_time();

create or replace function public._tr_customer_phone() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.phone_norm, '') !~ '^[0-9]{9,15}$' then
    raise exception 'Enter a valid mobile number (9 to 15 digits)';
  end if;
  return new;
end $$;
drop trigger if exists customer_phone_rules on public.customers;
create trigger customer_phone_rules before insert or update of phone_norm on public.customers
  for each row execute function public._tr_customer_phone();

create or replace function public._tr_line_needs_tech() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.technician_id is null then raise exception 'Choose a technician for %', new.name; end if;
  return new;
end $$;
drop trigger if exists line_needs_technician on public.booking_lines;
create trigger line_needs_technician before insert on public.booking_lines
  for each row execute function public._tr_line_needs_tech();

-- "customer is done" tells reception when an extra is still waiting for confirmation
create or replace function public._tr_notify_ready() returns trigger language plpgsql security definer set search_path = public as $$
declare v_total numeric; v_pending int;
begin
  select total into v_total from booking_totals(new.id);
  select count(*) into v_pending from booking_lines where booking_id = new.id and status = 'active' and not confirmed;
  perform _notify(array['reception'], 'ready', new.customer_name || ' is done',
    'All technicians finished · ' || new.ref || coalesce(' · AED ' || to_char(v_total, 'FM999990.00'), '') ||
    case when v_pending > 0 then ' · ' || v_pending || ' extra(s) waiting for you to confirm' else '' end,
    '#/jobcards/' || new.id, new.id);
  return new;
end $$;
revoke execute on function public._tr_booking_time(), public._tr_customer_phone(), public._tr_line_needs_tech(), public._tr_notify_ready() from public, anon, authenticated;

insert into public.patch_log (patch, name) values (37, 'Booking rules: hours, closed days, past days, phone, technician') on conflict (patch) do nothing;
notify pgrst, 'reload schema';

-- ===== patch_38_summary_cancel.sql =====
-- Patch 38: day summary and cancellation fixes.
--  1. The day summary counted "Completed" by the booking date but listed the jobs by completion date, so the two could disagree.
--     Completed is now counted by the day it was completed, the same as the list and the payments.
--  2. A booking that holds payments can no longer be cancelled or marked no-show (remove or refund the payment first),
--     so money is never left sitting on a dead booking.
-- Safe to run more than once.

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
    'counts', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb) from (
        select status, count(*) n from bookings where status <> 'Completed' and start_at >= v_from and start_at < v_to group by status
        union all
        select 'Completed', count(*) from bookings where status = 'Completed' and completed_at >= v_from and completed_at < v_to having count(*) > 0) c),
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

grant execute on function public.day_summary(date) to authenticated;

create or replace function public._tr_no_cancel_with_payment() returns trigger language plpgsql security definer set search_path = public as $$
declare v_paid numeric;
begin
  if new.status in ('Cancelled','No Show') and old.status is distinct from new.status then
    select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = new.id;
    if v_paid > 0 then
      raise exception 'AED % was taken on this booking. Remove the payment (or refund it) before cancelling', to_char(v_paid, 'FM999990.00');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists no_cancel_with_payment on public.bookings;
create trigger no_cancel_with_payment before update of status on public.bookings for each row execute function public._tr_no_cancel_with_payment();

insert into public.patch_log (patch, name) values (38, 'Day summary counts and no cancelling with payments') on conflict (patch) do nothing;
