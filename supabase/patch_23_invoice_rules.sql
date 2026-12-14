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
