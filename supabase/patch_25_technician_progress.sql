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
