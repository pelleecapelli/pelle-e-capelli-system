-- PART 2 of 3: patches 1 to 15. Run after part 1.

-- ===== patch_01_reception_service_done.sql =====
-- Patch 1: reception / manager can mark a service as done when the technician has not.
-- Run once in Supabase → SQL Editor. Safe to run again.

create or replace function public.set_booking_status(p_id uuid, p_status text, p_reason text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_b bookings; v_mine boolean; v_late int;
begin
  select * into v_b from bookings where id = p_id for update;
  if not found then raise exception 'Booking not found'; end if;
  v_mine := v_role = 'technician' and exists (select 1 from booking_lines l where l.booking_id = p_id and l.technician_id = public.current_tech_id());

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
      -- reception/manager can mark the service done when the technician has not (recorded in the log)
      if not (v_b.status in ('Arrived','In Progress') or (v_b.location = 'HS' and v_b.status = 'Confirmed')) then
        raise exception 'The service can only be marked done after the customer has arrived';
      end if;
      update bookings set status = 'Service Done', done_at = now(), started_at = coalesce(started_at, now()) where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind, detail) values (p_id, 'service_done', jsonb_build_object('by', 'front_desk', 'note', p_reason));
    elsif p_status = 'In Progress' then
      raise exception 'The technician starts the service';
    else
      raise exception 'Unsupported status change';
    end if;
  elsif v_mine then
    if p_status = 'In Progress' then
      if not ((v_b.location = 'IS' and v_b.status = 'Arrived') or (v_b.location = 'HS' and v_b.status = 'Confirmed')) then
        raise exception 'This booking is not ready to start';
      end if;
      update bookings set status = 'In Progress', started_at = now() where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind) values (p_id, 'started');
    elsif p_status = 'Service Done' then
      if v_b.status <> 'In Progress' then raise exception 'Start the service first'; end if;
      update bookings set status = 'Service Done', done_at = now() where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind) values (p_id, 'service_done');
    else
      raise exception 'Not allowed' using errcode = '42501';
    end if;
  else
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return v_b;
end $$;

grant execute on function public.set_booking_status(uuid,text,text) to authenticated;

-- ===== patch_02_from_prices.sql =====
-- Patch 2: "From" (starting-price) services. Run once in Supabase → SQL Editor. Safe to run again.

alter table public.services      add column if not exists price_type text not null default 'fixed' check (price_type in ('fixed','from'));
alter table public.booking_lines add column if not exists price_type text not null default 'fixed' check (price_type in ('fixed','from'));
alter table public.booking_lines add column if not exists price_confirmed boolean not null default true;
alter table public.booking_lines add column if not exists price_reason text;
alter table public.booking_lines add column if not exists price_changed_by uuid;
alter table public.booking_lines add column if not exists price_changed_at timestamptz;
alter table public.settings      add column if not exists price_reasons text[] not null default
  '{Longer or thicker hair,Extra product used,Special request,Added treatment,Other}';

-- Sample: Facial and Hair colour start from their listed price
update public.services set price_type = 'from' where code in ('SK-001','HR-020');

-- Every new standalone line of a "from" service starts at the base price, waiting for the final price
create or replace function public._line_price_type() returns trigger
language plpgsql security definer set search_path = public as $$
declare t text;
begin
  if new.service_id is not null and new.combo_id is null then
    select price_type into t from services where id = new.service_id;
    if t = 'from' then new.price_type := 'from'; new.price_confirmed := false; end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_line_price_type on public.booking_lines;
create trigger trg_line_price_type before insert on public.booking_lines for each row execute function public._line_price_type();

-- Reception / manager set the final price of a "from" line (never below the base price)
create or replace function public.set_line_price(p_line uuid, p_price numeric, p_reason text default null)
returns public.booking_lines
language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings; v_old numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  if not found then raise exception 'Service not found'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['Confirmed','Arrived','In Progress','Service Done']);
  if l.status <> 'active' then raise exception 'This service is cancelled'; end if;
  if l.price_type <> 'from' or l.combo_id is not null then raise exception 'This service has a fixed price'; end if;
  if p_price is null or p_price < l.list_price then
    raise exception 'The final price cannot be below the starting price (%)', to_char(l.list_price, 'FM999990.00');
  end if;
  p_price := round(p_price, 2);
  if p_price <> l.list_price and coalesce(trim(p_reason), '') = '' then raise exception 'Choose a reason for the price change'; end if;
  v_old := l.price;
  update booking_lines set price = p_price, price_confirmed = true, price_reason = nullif(trim(p_reason), ''),
         price_changed_by = auth.uid(), price_changed_at = now()
   where id = p_line returning * into l;
  perform public._discount_recheck(l.booking_id);
  perform public._event(l.booking_id, 'price_set', jsonb_build_object('service', l.name, 'from', v_old, 'to', p_price, 'base', l.list_price, 'reason', p_reason));
  return l;
end $$;
grant execute on function public.set_line_price(uuid, numeric, text) to authenticated;

-- A job card cannot be completed while a "from" price is not confirmed
create or replace function public._block_unconfirmed_prices() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'Completed' and old.status <> 'Completed'
     and exists (select 1 from booking_lines where booking_id = new.id and status = 'active' and not price_confirmed) then
    raise exception 'Confirm the final price of the services marked "from" first';
  end if;
  return new;
end $$;
drop trigger if exists trg_block_unconfirmed_prices on public.bookings;
create trigger trg_block_unconfirmed_prices before update on public.bookings for each row execute function public._block_unconfirmed_prices();

-- ===== patch_03_optional_is_price.sql =====
-- Patch 3: services and combos may be offered at home only (no salon price).
alter table public.services alter column price_is drop not null;
alter table public.combos   alter column price_is drop not null;

-- ===== patch_04_customer_flag.sql =====
-- Patch 4: "Blacklisted" flag on customers (free-text reason; warning only).
-- Reception and manager can set it. Only the manager can remove it.
alter table public.customers add column if not exists blacklisted boolean not null default false;
alter table public.customers add column if not exists blacklist_reason text;
alter table public.customers add column if not exists blacklisted_by uuid;
alter table public.customers add column if not exists blacklisted_at timestamptz;

create or replace function public.customers_flag_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.blacklisted := false; new.blacklist_reason := null; new.blacklisted_by := null; new.blacklisted_at := null;
    return new;
  end if;
  if new.blacklisted is distinct from old.blacklisted or new.blacklist_reason is distinct from old.blacklist_reason then
    if new.blacklisted then
      if coalesce(trim(new.blacklist_reason), '') = '' then raise exception 'Give a reason for the blacklist flag'; end if;
      new.blacklist_reason := trim(new.blacklist_reason);
      if not old.blacklisted then new.blacklisted_by := auth.uid(); new.blacklisted_at := now(); end if;
    else
      if public.current_role_name() is distinct from 'manager' then raise exception 'Only the manager can remove the blacklist flag'; end if;
      new.blacklist_reason := null; new.blacklisted_by := null; new.blacklisted_at := null;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists customers_flag_guard on public.customers;
create trigger customers_flag_guard before insert or update on public.customers for each row execute function public.customers_flag_guard();

-- The flag and notes for the customer of one booking; technicians get it only for bookings they work on.
create or replace function public.booking_customer_flag(p_booking uuid)
returns table (blacklisted boolean, blacklist_reason text, notes text)
language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_tech uuid := public.current_tech_id();
begin
  if v_role is null then return; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech) then return; end if;
  return query select c.blacklisted, c.blacklist_reason, c.notes from bookings b join customers c on c.id = b.customer_id where b.id = p_booking;
end $$;
revoke all on function public.booking_customer_flag(uuid) from public;
grant execute on function public.booking_customer_flag(uuid) to authenticated;

-- ===== patch_05_technician_job_summary.sql =====
-- Patch 5: a read-only summary of a job card for the technician working on it
-- (all services with prices and the total, so they can explain the cost to the customer).
-- Only for bookings the technician has a service in. No commission, payments or other staff details.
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
      'vat_rate', v_b.vat_rate, 'discount_status', v_b.discount_status, 'notes', v_b.notes),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code, 'qty', l.qty, 'price', l.price, 'list_price', l.list_price,
        'price_type', l.price_type, 'price_confirmed', l.price_confirmed, 'confirmed', l.confirmed, 'kind', l.kind, 'reported_by', l.reported_by, 'combo_code', l.combo_code,
        'technician', t.name, 'mine', l.technician_id = v_tech, 'start_at', l.start_at, 'end_at', l.end_at) order by l.start_at, l.name)
        from booking_lines l join technicians t on t.id = l.technician_id where l.booking_id = p_booking and l.status = 'active'), '[]'::jsonb),
    'totals', jsonb_build_object('subtotal', v_t.subtotal, 'discount', v_t.discount, 'vat', v_t.vat, 'total', v_t.total));
end $$;
revoke all on function public.technician_job_summary(uuid) from public;
grant execute on function public.technician_job_summary(uuid) to authenticated;

-- ===== patch_06_booking_notes.sql =====
-- Patch 6: notes from technicians to reception, attached to a booking.
create table if not exists public.booking_notes (
  id          uuid primary key default gen_random_uuid(),
  booking_id  uuid not null references public.bookings(id) on delete cascade,
  author      uuid default auth.uid(),
  author_name text not null,
  author_role text not null,
  body        text not null check (length(trim(body)) > 0 and length(body) <= 1000),
  created_at  timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid
);
create index if not exists booking_notes_booking_idx on public.booking_notes (booking_id, created_at);
create index if not exists booking_notes_open_idx on public.booking_notes (booking_id) where resolved_at is null;

alter table public.booking_notes enable row level security;
drop policy if exists "front desk read notes" on public.booking_notes;
create policy "front desk read notes" on public.booking_notes for select to authenticated
  using (public.current_role_name() in ('reception','manager','owner'));
grant select on public.booking_notes to authenticated;
grant all on public.booking_notes to service_role;

-- A technician (on a booking they work on) or the front desk writes a note
create or replace function public.add_booking_note(p_booking uuid, p_body text) returns void
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_name text;
begin
  if v_role is null then raise exception 'Not allowed'; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then
    raise exception 'You can only add notes to your own jobs'; end if;
  if v_role = 'owner' then raise exception 'Not allowed'; end if;
  if coalesce(trim(p_body), '') = '' then raise exception 'Write the note first'; end if;
  select coalesce(nullif(full_name, ''), 'Staff') into v_name from profiles where user_id = auth.uid();
  insert into booking_notes (booking_id, author_name, author_role, body) values (p_booking, v_name, v_role, trim(p_body));
end $$;

-- Notes of one booking (technicians only for bookings they work on)
create or replace function public.booking_notes_for(p_booking uuid) returns setof public.booking_notes
language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name();
begin
  if v_role is null then return; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then return; end if;
  return query select * from booking_notes where booking_id = p_booking order by created_at;
end $$;

-- Reception marks a note as seen
create or replace function public.resolve_booking_note(p_note uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_front_desk() then raise exception 'Only reception or the manager can do this'; end if;
  update booking_notes set resolved_at = now(), resolved_by = auth.uid() where id = p_note and resolved_at is null;
end $$;

revoke all on function public.add_booking_note(uuid, text), public.booking_notes_for(uuid), public.resolve_booking_note(uuid) from public;
grant execute on function public.add_booking_note(uuid, text), public.booking_notes_for(uuid), public.resolve_booking_note(uuid) to authenticated;

-- ===== patch_07_extras_setting.sql =====
-- Patch 7: setting for technicians' extra services (reception must confirm = default, or they count at once).
-- Run once in the Supabase SQL Editor. Also refreshes the job summary so it can mark technician-added extras.
alter table public.settings add column if not exists extras_need_confirmation boolean not null default true;

create or replace function public.add_line(p_booking uuid, p_service uuid, p_qty int default 1, p_tech uuid default null)
returns public.booking_lines
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); b bookings; s services; v_tech uuid; v_price numeric; v_line booking_lines; v_front boolean; v_conf boolean;
begin
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  v_front := v_role in ('reception','manager');
  if v_front then
    perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
    v_tech := p_tech;
  elsif v_role = 'technician' and exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then
    perform public._lock_check(b, array['In Progress']);
    v_tech := public.current_tech_id();
  else raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_tech is null then raise exception 'Choose the technician who did the service'; end if;
  -- an extra counts at once when reception added it, or when the salon setting says technicians' extras need no confirmation
  v_conf := v_front or not coalesce((select extras_need_confirmation from settings where id = 1), true);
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
          'additional', case when v_front then 'reception' else 'technician' end, v_conf)
  returning * into v_line;
  if v_conf then perform public._discount_recheck(p_booking); end if;
  perform public._event(p_booking, 'line_added', jsonb_build_object('service', s.name, 'qty', p_qty, 'confirmed', v_conf));
  return v_line;
end $$;

create or replace function public.confirm_line(p_line uuid, p_accept boolean default true)
returns void language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  -- reject also works on a technician's extra that counted at once (setting: no confirmation needed)
  if not found or l.kind <> 'additional' or (l.confirmed and (p_accept or l.reported_by is distinct from 'technician')) then raise exception 'Nothing to confirm'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
  if p_accept then
    update booking_lines set confirmed = true where id = p_line;
    perform public._discount_recheck(l.booking_id);
    perform public._event(l.booking_id, 'line_confirmed', jsonb_build_object('service', l.name));
  else
    delete from booking_lines where id = p_line;
    if l.confirmed then perform public._discount_recheck(l.booking_id); end if;
    perform public._event(l.booking_id, 'line_rejected', jsonb_build_object('service', l.name));
  end if;
end $$;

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
      'vat_rate', v_b.vat_rate, 'discount_status', v_b.discount_status, 'notes', v_b.notes),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code, 'qty', l.qty, 'price', l.price, 'list_price', l.list_price,
        'price_type', l.price_type, 'price_confirmed', l.price_confirmed, 'confirmed', l.confirmed, 'kind', l.kind, 'reported_by', l.reported_by, 'combo_code', l.combo_code,
        'technician', t.name, 'mine', l.technician_id = v_tech, 'start_at', l.start_at, 'end_at', l.end_at) order by l.start_at, l.name)
        from booking_lines l join technicians t on t.id = l.technician_id where l.booking_id = p_booking and l.status = 'active'), '[]'::jsonb),
    'totals', jsonb_build_object('subtotal', v_t.subtotal, 'discount', v_t.discount, 'vat', v_t.vat, 'total', v_t.total));
end $$;

-- ===== patch_08_tips_per_job.sql =====
-- Patch 08: the daily close report lists the tips (per technician) and the payment methods of each job card.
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

grant execute on function public.day_summary(date) to authenticated;

-- ===== patch_09_reports.sql =====
-- Patch 09: data for the Reports page (reception, manager and owner only). Safe to run more than once.
create or replace function public.report_data(p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public.current_role_name(); v_from timestamptz; v_to timestamptz; res jsonb;
begin
  if r not in ('reception','manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_to < p_from or p_to - p_from > 800 then raise exception 'Choose a valid date range'; end if;
  v_from := p_from::timestamp at time zone 'Asia/Dubai'; v_to := (p_to + 1)::timestamp at time zone 'Asia/Dubai';
  select jsonb_build_object(
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object('id', b.id, 'ref', b.ref, 'day', (b.completed_at at time zone 'Asia/Dubai')::date, 'customer_id', b.customer_id,
               'customer', b.customer_name, 'phone', c.phone, 'location', b.location, 'subtotal', t.subtotal, 'discount', t.discount, 'vat', t.vat, 'total', t.total,
               'tips', (select coalesce(sum(k.amount), 0) from booking_tips k where k.booking_id = b.id),
               'technicians', (select string_agg(distinct te.name, ', ') from booking_lines l join technicians te on te.id = l.technician_id where l.booking_id = b.id and l.status = 'active'),
               'pay', (select coalesce(jsonb_agg(jsonb_build_object('method', x.method, 'amount', x.amt) order by x.method), '[]'::jsonb) from (select method, sum(amount) amt from booking_payments where booking_id = b.id group by 1) x),
               'tips_by', (select coalesce(jsonb_agg(jsonb_build_object('technician', te2.name, 'amount', k.amt) order by te2.name), '[]'::jsonb) from (select technician_id, sum(amount) amt from booking_tips where booking_id = b.id group by 1) k join technicians te2 on te2.id = k.technician_id),
               'prior', exists (select 1 from bookings o where o.customer_id = b.customer_id and o.status = 'Completed' and o.completed_at < v_from)) order by b.completed_at)
        from bookings b left join customers c on c.id = b.customer_id cross join lateral public.booking_totals(b.id) t
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to), '[]'::jsonb),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object('booking_id', l.booking_id, 'name', l.name, 'category', coalesce(s.category, case when l.combo_id is not null then 'Combos' else 'Other' end),
               'technician_id', l.technician_id, 'technician', te.name, 'qty', l.qty, 'amount', l.price * l.qty))
        from booking_lines l join bookings b on b.id = l.booking_id join technicians te on te.id = l.technician_id left join services s on s.id = l.service_id
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to and l.status = 'active' and l.confirmed), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('day', (b.completed_at at time zone 'Asia/Dubai')::date, 'method', p.method, 'amount', p.amount))
        from booking_payments p join bookings b on b.id = p.booking_id
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to), '[]'::jsonb),
    'refunds', coalesce((
      select jsonb_agg(jsonb_build_object('day', (rf.decided_at at time zone 'Asia/Dubai')::date, 'ref', b.ref, 'customer', b.customer_name, 'method', rf.method, 'amount', rf.amount, 'reason', rf.reason))
        from booking_refunds rf join bookings b on b.id = rf.booking_id
       where rf.status = 'approved' and rf.decided_at >= v_from and rf.decided_at < v_to), '[]'::jsonb),
    'tips', coalesce((
      select jsonb_agg(jsonb_build_object('technician', te.name, 'method', k.method, 'amount', k.amount))
        from booking_tips k join technicians te on te.id = k.technician_id
       where k.created_at >= v_from and k.created_at < v_to), '[]'::jsonb),
    'bookings', coalesce((
      select jsonb_agg(jsonb_build_object('ref', b.ref, 'status', b.status, 'day', (b.start_at at time zone 'Asia/Dubai')::date,
               'dow', extract(dow from b.start_at at time zone 'Asia/Dubai')::int, 'hour', extract(hour from b.start_at at time zone 'Asia/Dubai')::int,
               'location', b.location, 'customer', b.customer_name, 'phone', c.phone))
        from bookings b left join customers c on c.id = b.customer_id
       where b.start_at >= v_from and b.start_at < v_to), '[]'::jsonb),
    'customers', coalesce((
      select jsonb_agg(jsonb_build_object('name', c.name, 'phone', c.phone, 'created', (c.created_at at time zone 'Asia/Dubai')::date, 'blacklisted', c.blacklisted,
               'reason', c.blacklist_reason, 'since', (c.blacklisted_at at time zone 'Asia/Dubai')::date, 'visits', coalesce(a.visits, 0), 'spent', coalesce(a.spent, 0), 'last_visit', a.last_visit))
        from customers c
        left join lateral (select count(*) visits, coalesce(sum(t.total), 0) spent, (max(o.completed_at) at time zone 'Asia/Dubai')::date last_visit
                             from bookings o cross join lateral public.booking_totals(o.id) t where o.customer_id = c.id and o.status = 'Completed') a on true
       where coalesce(a.visits, 0) > 0 or c.blacklisted), '[]'::jsonb)
  ) into res;
  return res;
end $$;
grant execute on function public.report_data(date, date) to authenticated;

-- ===== patch_10_lists.sql =====
-- Patch 10: configurable lists (payment methods, cancellation / no-show reasons).
-- Safe to run more than once.

alter table public.settings add column if not exists payment_methods text[] not null default array['Cash','Card','Bank transfer','Other'];
alter table public.settings add column if not exists cancel_reasons  text[] not null default array['Customer cancelled','No answer','Technician unavailable','Weather','Other'];

-- Cash and Card must always exist: the reports and the daily close rely on them.
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'settings_methods_core') then
    alter table public.settings add constraint settings_methods_core check (payment_methods @> array['Cash','Card']);
  end if;
end $$;

-- The old fixed lists of methods on the three tables are replaced by one check against the settings.
do $$ declare c record; begin
  for c in select con.conname, rel.relname from pg_constraint con join pg_class rel on rel.oid = con.conrelid
           where rel.relnamespace = 'public'::regnamespace and rel.relname in ('booking_payments','booking_refunds','booking_tips')
             and con.contype = 'c' and pg_get_constraintdef(con.oid) ilike '%method%'
  loop execute format('alter table public.%I drop constraint %I', c.relname, c.conname); end loop;
end $$;

create or replace function public._check_method() returns trigger language plpgsql as $$
declare v_list text[];
begin
  select payment_methods into v_list from public.settings where id = 1;
  if tg_table_name = 'booking_tips' then
    if new.method = 'Cash' then raise exception 'Cash tips are not recorded'; end if;
  end if;
  if not (new.method = any (coalesce(v_list, array['Cash','Card','Bank transfer','Other']))) then
    raise exception 'Payment method "%" is not in the list (Setup → Lists & options)', new.method;
  end if;
  return new;
end $$;

drop trigger if exists trg_check_method on public.booking_payments;
create trigger trg_check_method before insert on public.booking_payments for each row execute function public._check_method();
drop trigger if exists trg_check_method on public.booking_refunds;
create trigger trg_check_method before insert on public.booking_refunds for each row execute function public._check_method();
drop trigger if exists trg_check_method on public.booking_tips;
create trigger trg_check_method before insert on public.booking_tips for each row execute function public._check_method();

-- complete_booking had the tip methods written into it; make it use the list instead.
do $$ declare d text; old text := $q$not in ('Card','Bank transfer','Other')$q$; new text := $q$= 'Cash' or not ((tip->>'method') = any (coalesce((select payment_methods from public.settings where id = 1), array[]::text[])))$q$;
begin
  select pg_get_functiondef('public.complete_booking(uuid,text,jsonb)'::regprocedure) into d;
  if position('coalesce(tip->>''method'', '''') ' || old in d) > 0 then
    d := replace(d, 'coalesce(tip->>''method'', '''') ' || old, 'coalesce(tip->>''method'', '''') ' || new);
    d := replace(d, 'Tip method must be Card, Bank transfer or Other (cash tips are not recorded)', 'Choose a tip method from the list (cash tips are not recorded)');
    execute d;
  elsif position('payment_methods' in d) = 0 then
    raise exception 'complete_booking was not in the expected form - send this message to Claude';
  end if;
end $$;

-- The salon logo (a small picture stored as text, uploaded in Setup -> Salon settings).
alter table public.settings add column if not exists logo text;

-- ===== patch_11_fix_tip_check.sql =====
-- Patch 11: fixes "operator does not exist: text = text[]" when completing a job card (introduced by Patch 10).
-- Safe to run more than once.
do $$ declare d text; bad text := 'any ((select payment_methods from public.settings where id = 1))';
begin
  select pg_get_functiondef('public.complete_booking(uuid,text,jsonb)'::regprocedure) into d;
  if position(bad in d) > 0 then
    execute replace(d, bad, 'any (coalesce((select payment_methods from public.settings where id = 1), array[]::text[]))');
  elsif position('payment_methods' in d) = 0 then
    raise exception 'complete_booking is not in the expected form - send this message to Claude';
  end if;
end $$;

-- ===== patch_12_reopen_closed_day.sql =====
-- Patch 12: a job card of a closed day cannot be reopened until the day itself is reopened (Close the day -> Reopen).
-- Safe to run more than once.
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
  return b;
end $$;

-- ===== patch_13_dashboard_extra.sql =====
-- Patch 13: extra figures for the redesigned dashboard (front desk and owner only)
create or replace function public.dashboard_extra(p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); res jsonb;
begin
  if r not in ('reception','manager','owner') then return '{}'::jsonb; end if;
  select jsonb_build_object(
    'completed', (select count(*) from bookings b where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to),
    'lost', (select count(*) from bookings b where b.status in ('Cancelled','No Show') and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to),
    'new_customers', (select count(*) from customers c where (c.created_at at time zone 'Asia/Dubai')::date between p_from and p_to),
    'status', coalesce((select jsonb_agg(jsonb_build_object('status', s.status, 'n', s.n) order by s.n desc)
        from (select b.status, count(*) as n from bookings b where (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1) s), '[]'::jsonb),
    'categories', coalesce((select jsonb_agg(jsonb_build_object('name', q.cat, 'revenue', q.rev) order by q.rev desc)
        from (select coalesce(sv.category, 'Other') as cat, round(sum(l.price * l.qty), 2) as rev
                from bookings b join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
                left join services sv on sv.id = l.service_id
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
               group by 1) q), '[]'::jsonb),
    'heat', coalesce((select jsonb_agg(jsonb_build_object('dow', h.dow, 'hour', h.hr, 'n', h.n))
        from (select extract(dow from b.start_at at time zone 'Asia/Dubai')::int as dow, extract(hour from b.start_at at time zone 'Asia/Dubai')::int as hr, count(*) as n
                from bookings b where b.status not in ('Cancelled','No Show') and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1, 2) h), '[]'::jsonb),
    'weeks', coalesce((select jsonb_agg(jsonb_build_object('week', w.wk, 'new', w.nw, 'returning', w.rt) order by w.wk)
        from (select x.wk, count(*) filter (where date_trunc('week', fb.f at time zone 'Asia/Dubai')::date = x.wk) as nw,
                     count(*) filter (where date_trunc('week', fb.f at time zone 'Asia/Dubai')::date <> x.wk) as rt
                from (select distinct date_trunc('week', b.start_at at time zone 'Asia/Dubai')::date as wk, b.customer_id
                        from bookings b where b.status not in ('Cancelled','No Show') and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to) x
                join (select customer_id, min(start_at) as f from bookings where status not in ('Cancelled','No Show') group by 1) fb on fb.customer_id = x.customer_id
               group by x.wk) w), '[]'::jsonb)
  ) into res;
  return res;
end $$;
grant execute on function public.dashboard_extra(date, date) to authenticated;

-- ===== patch_14_audit_log.sql =====
-- Patch 14: audit log (who changed what, and when). Safe to run more than once.
create table if not exists public.audit_log (
  id         uuid primary key default gen_random_uuid(),
  at         timestamptz not null default now(),
  actor      uuid,
  actor_name text,
  area       text not null,          -- setup | staff | customers | close | jobs | system
  action     text not null,
  detail     jsonb not null default '{}'
);
create index if not exists audit_log_at_idx on public.audit_log (at desc);
grant select on public.audit_log to authenticated;
grant all on public.audit_log to service_role;
alter table public.audit_log enable row level security;
drop policy if exists "managers and owner read" on public.audit_log;
create policy "managers and owner read" on public.audit_log for select to authenticated using (public.current_role_name() in ('manager','owner'));

create or replace function public._audit(p_area text, p_action text, p_detail jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into audit_log (actor, actor_name, area, action, detail)
  values (auth.uid(), coalesce((select full_name from profiles where user_id = auth.uid()), case when auth.uid() is null then 'SQL editor' else 'Unknown' end), p_area, p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

-- one trigger function for the setup tables: records only the columns that changed
create or replace function public._audit_row() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb; k text; d jsonb := '{}'::jsonb; area text; label text; row_ jsonb;
begin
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

do $$
declare t text;
begin
  foreach t in array array['services','combos','combo_items','commission_rules','salon_targets','settings','technicians','technician_services','areas','customers'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists trg_audit on public.%I', t);
      execute format('create trigger trg_audit after %s on public.%I for each row execute function public._audit_row()', case when t = 'customers' then 'update or delete' else 'insert or update or delete' end, t);
    end if;
  end loop;
end $$;

create or replace function public.audit_list(p_area text default null, p_limit int default 200)
returns setof public.audit_log language plpgsql stable security definer set search_path = public as $$
begin
  if public.current_role_name() not in ('manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  return query select * from audit_log a where (p_area is null or a.area = p_area) order by a.at desc limit least(greatest(p_limit, 1), 500);
end $$;
grant execute on function public.audit_list(text, int) to authenticated;

-- the Staff screen records account changes it makes through the staff-admin function
create or replace function public.audit_staff(p_user uuid, p_action text, p_detail jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Not allowed' using errcode = '42501'; end if;
  perform public._audit('staff', p_action, jsonb_build_object('item', coalesce((select full_name from profiles where user_id = p_user), p_user::text)) || coalesce(p_detail, '{}'::jsonb));
end $$;
grant execute on function public.audit_staff(uuid, text, jsonb) to authenticated;
revoke execute on function public._audit(text, text, jsonb), public._audit_row() from public, anon, authenticated;

-- ===== patch_15_reassign.sql =====
-- Patch 15: reassign a service to another technician, bulk reassign, and a guard on deactivating staff.
-- Run Patch 14 first. Safe to run more than once.
create or replace function public._reassign_line(p_line uuid, p_tech uuid, p_reason text, p_manager boolean)
returns void language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings; t technicians; v_buffer int; v_hs boolean; v_from text;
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

create or replace function public.reassign_line(p_line uuid, p_tech uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  perform public._reassign_line(p_line, p_tech, p_reason, public.current_role_name() = 'manager');
end $$;

-- upcoming lines (not yet done) of one technician
create or replace function public._upcoming_lines(p_tech uuid) returns setof public.booking_lines
language sql stable security definer set search_path = public as $$
  select l.* from booking_lines l join bookings b on b.id = l.booking_id
   where l.technician_id = p_tech and l.status = 'active' and l.start_at >= now() and b.status in ('Confirmed','Arrived')
$$;

create or replace function public.reassign_upcoming(p_from uuid, p_to uuid, p_reason text)
returns int language plpgsql security definer set search_path = public as $$
declare r booking_lines; n int := 0; v_ref text;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  for r in select * from public._upcoming_lines(p_from) order by start_at loop
    select ref into v_ref from bookings where id = r.booking_id;
    begin
      perform public._reassign_line(r.id, p_to, p_reason, public.current_role_name() = 'manager');
    exception when others then
      raise exception '%: %', v_ref, sqlerrm;
    end;
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.staff_open_work(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_tech uuid;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Not allowed' using errcode = '42501'; end if;
  select technician_id into v_tech from profiles where user_id = p_user;
  if v_tech is null then return jsonb_build_object('technician_id', null, 'lines', 0, 'tips_owed', 0, 'payouts_unsigned', 0); end if;
  return jsonb_build_object('technician_id', v_tech,
    'lines', (select count(*) from public._upcoming_lines(v_tech)),
    'tips_owed', coalesce((select sum(amount) from booking_tips where technician_id = v_tech and status = 'owed'), 0),
    'payouts_unsigned', (select count(*) from tip_payouts where technician_id = v_tech and signed_at is null));
end $$;

-- a technician with upcoming work cannot be switched off until it is reassigned
create or replace function public._block_deactivate() returns trigger
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if old.active and not new.active and old.technician_id is not null then
    select count(*) into n from public._upcoming_lines(old.technician_id);
    if n > 0 then raise exception '% upcoming service(s) must be reassigned before this account is switched off', n; end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_block_deactivate on public.profiles;
create trigger trg_block_deactivate before update on public.profiles for each row execute function public._block_deactivate();

grant execute on function public.reassign_line(uuid, uuid, text), public.reassign_upcoming(uuid, uuid, text), public.staff_open_work(uuid) to authenticated;
revoke execute on function public._reassign_line(uuid, uuid, text, boolean), public._upcoming_lines(uuid), public._block_deactivate() from public, anon, authenticated;
