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
