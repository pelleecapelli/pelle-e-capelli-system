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
