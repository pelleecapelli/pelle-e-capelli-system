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
