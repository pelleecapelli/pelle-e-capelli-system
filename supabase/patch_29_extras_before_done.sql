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
