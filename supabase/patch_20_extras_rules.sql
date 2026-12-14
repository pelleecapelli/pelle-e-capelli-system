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
