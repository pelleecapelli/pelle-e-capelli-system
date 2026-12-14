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
