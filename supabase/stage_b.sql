-- =====================================================================
-- Pelle E Capelli — Stage B: job card (extras, line cancellation, discounts,
-- split payments, tips, completion lock, refunds)
-- Run ONCE after schema.sql: Supabase → SQL Editor → New query → paste → Run.
-- Safe to run again (it only adds things that are missing).
-- =====================================================================

alter table public.settings
  add column if not exists discount_reasons text[] not null default
    array['Loyal customer','Service recovery','Friends & family','Promotion','Other'];
alter table public.settings add column if not exists extras_need_confirmation boolean not null default true;

alter table public.booking_lines add column if not exists confirmed boolean not null default true;  -- false = reported by a technician, waiting for reception

alter table public.bookings
  add column if not exists discount_requested_at timestamptz,
  add column if not exists discount_decided_at   timestamptz,
  add column if not exists discount_note         text,
  add column if not exists refunded_amount       numeric(10,2) not null default 0;

-- ---------------------------------------------------------------------
-- Payments, tips, refunds
-- ---------------------------------------------------------------------
create table if not exists public.booking_payments (
  id         uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  method     text not null check (method in ('Cash','Card','Bank transfer','Other')),
  amount     numeric(10,2) not null check (amount > 0),
  reference  text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists booking_payments_booking_idx on public.booking_payments (booking_id);

-- Tips are separate from sales (no VAT, no quota, no commission). Cash tips handed over directly are not recorded.
create table if not exists public.booking_tips (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references public.bookings(id) on delete cascade,
  technician_id uuid not null references public.technicians(id),
  method        text not null check (method in ('Card','Bank transfer','Other')),
  amount        numeric(10,2) not null check (amount > 0),
  status        text not null default 'owed' check (status in ('owed','paid')),
  paid_at       timestamptz,
  paid_by       uuid,
  created_at    timestamptz not null default now()
);
create index if not exists booking_tips_booking_idx on public.booking_tips (booking_id);
create index if not exists booking_tips_tech_idx    on public.booking_tips (technician_id, status);

create table if not exists public.booking_refunds (
  id           uuid primary key default gen_random_uuid(),
  booking_id   uuid not null references public.bookings(id) on delete cascade,
  amount       numeric(10,2) not null check (amount > 0),
  method       text not null check (method in ('Cash','Card','Bank transfer','Other')),
  reason       text not null,
  reverse_tip  boolean not null default false,
  status       text not null default 'requested' check (status in ('requested','approved','rejected')),
  requested_by uuid default auth.uid(),
  requested_at timestamptz not null default now(),
  decided_by   uuid,
  decided_at   timestamptz,
  decision_note text
);
create index if not exists booking_refunds_booking_idx on public.booking_refunds (booking_id);

-- ---------------------------------------------------------------------
-- Totals: one place that defines the money (the website mirrors it)
-- subtotal = active, confirmed lines · discount only when approved · VAT on the net · total
-- ---------------------------------------------------------------------
create or replace function public.booking_totals(p_id uuid)
returns table (subtotal numeric, discount numeric, vat numeric, total numeric)
language sql stable security definer set search_path = public as $$
  select s.sub, d.disc, round((s.sub - d.disc) * b.vat_rate, 2),
         round(s.sub - d.disc, 2) + round((s.sub - d.disc) * b.vat_rate, 2)
    from bookings b
   cross join lateral (select coalesce(sum(l.price * l.qty), 0)::numeric as sub
                         from booking_lines l where l.booking_id = b.id and l.status = 'active' and l.confirmed) s
   cross join lateral (select case when b.discount_status = 'approved' then least(b.discount_amount, s.sub) else 0 end as disc) d
   where b.id = p_id
$$;

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------
create or replace function public._event(p_booking uuid, p_kind text, p_detail jsonb default '{}')
returns void language sql security definer set search_path = public as
$$ insert into booking_events (booking_id, kind, detail) values (p_booking, p_kind, p_detail) $$;

-- Any change to what is being sold sends an approved discount back for approval
create or replace function public._discount_recheck(p_booking uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update bookings set discount_status = 'pending', discount_amount = 0, discount_decided_by = null, discount_decided_at = null
   where id = p_booking and discount_status = 'approved';
  if found then perform public._event(p_booking, 'discount_reapproval', '{}'); end if;
end $$;

create or replace function public._lock_check(b public.bookings, allowed text[])
returns void language plpgsql as $$
begin
  if b.status = 'Completed' then raise exception 'This job card is completed and locked. Ask a manager to reopen it.'; end if;
  if not (b.status = any (allowed)) then raise exception 'Not possible while the booking is %', b.status; end if;
end $$;

-- ---------------------------------------------------------------------
-- Extra services
-- ---------------------------------------------------------------------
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

-- Reception confirms (or rejects) an extra a technician reported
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

-- ---------------------------------------------------------------------
-- Cancel a service on the job card (reason required).
-- Before the service starts reception can do it; after that only a manager.
-- A combo part: the other part(s) go back to their regular code and normal price. p_whole cancels the whole combo.
-- ---------------------------------------------------------------------
create or replace function public.cancel_line(p_line uuid, p_reason text, p_whole boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); l booking_lines; b bookings; v_ids uuid[]; v_techs uuid[]; t uuid;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for cancelling the service'; end if;
  select * into l from booking_lines where id = p_line;
  if not found or l.status <> 'active' then raise exception 'Service not found or already cancelled'; end if;
  select * into b from bookings where id = l.booking_id for update;
  if b.status = 'Completed' then raise exception 'This job card is completed and locked. Use a refund, or ask a manager to reopen it.'; end if;
  if b.status in ('In Progress','Service Done') then
    if v_role <> 'manager' then raise exception 'The service has started. Only a manager can cancel a service now.'; end if;
  elsif b.status not in ('Confirmed','Arrived') then
    raise exception 'Not possible while the booking is %', b.status;
  end if;

  if p_whole and l.combo_id is not null then
    select array_agg(id), array_agg(distinct technician_id) into v_ids, v_techs
      from booking_lines where booking_id = l.booking_id and group_no = l.group_no and status = 'active';
  else
    v_ids := array[l.id]; v_techs := array[l.technician_id];
  end if;
  if not exists (select 1 from booking_lines where booking_id = l.booking_id and status = 'active' and id <> all (v_ids)) then
    raise exception 'That is the only service on this booking. Cancel the booking instead.';
  end if;

  update booking_lines set status = 'cancelled', cancel_reason = trim(p_reason), cancelled_by = auth.uid(), cancelled_at = now()
   where id = any (v_ids);
  -- the rest of a combo becomes ordinary services at their normal price
  if l.combo_id is not null and not p_whole then
    update booking_lines set combo_id = null, combo_code = null, price = list_price
     where booking_id = l.booking_id and group_no = l.group_no and status = 'active' and combo_id is not null;
  end if;
  -- free the technician's calendar if they have nothing left on this booking
  foreach t in array v_techs loop
    if not exists (select 1 from booking_lines where booking_id = l.booking_id and technician_id = t and status = 'active') then
      update booking_blocks set active = false where booking_id = l.booking_id and technician_id = t;
    end if;
  end loop;
  perform public._discount_recheck(l.booking_id);
  perform public._event(l.booking_id, 'line_cancelled', jsonb_build_object('service', l.name, 'reason', trim(p_reason), 'whole_combo', p_whole and l.combo_id is not null));
end $$;

-- ---------------------------------------------------------------------
-- Discounts: every discount needs the manager's approval; capped (settings.discount_cap)
-- ---------------------------------------------------------------------
create or replace function public.request_discount(p_booking uuid, p_pct numeric, p_reason text, p_note text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings; cfg settings; sub numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
  select * into cfg from settings where id = 1;
  if coalesce(p_pct, 0) <= 0 then
    update bookings set discount_pct = 0, discount_amount = 0, discount_status = 'none', discount_reason = null, discount_note = null,
           discount_by = null, discount_decided_by = null, discount_requested_at = null, discount_decided_at = null
     where id = p_booking returning * into b;
    perform public._event(p_booking, 'discount_removed', '{}');
    return b;
  end if;
  if p_pct > cfg.discount_cap then raise exception 'The maximum discount is % %%', round(cfg.discount_cap * 100, 1); end if;
  if not (coalesce(p_reason, '') = any (cfg.discount_reasons)) then raise exception 'Choose a discount reason from the list'; end if;
  select subtotal into sub from public.booking_totals(p_booking);
  update bookings set discount_pct = p_pct, discount_amount = round(coalesce(sub, 0) * p_pct, 2), discount_status = 'pending',
         discount_reason = p_reason, discount_note = nullif(trim(p_note), ''), discount_by = auth.uid(), discount_requested_at = now(),
         discount_decided_by = null, discount_decided_at = null
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'discount_requested', jsonb_build_object('pct', p_pct, 'reason', p_reason));
  return b;
end $$;

create or replace function public.decide_discount(p_booking uuid, p_approve boolean, p_note text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings; sub numeric;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can decide a discount' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.discount_status <> 'pending' then raise exception 'There is no pending discount on this booking'; end if;
  if b.status = 'Completed' then raise exception 'This job card is completed and locked'; end if;
  select subtotal into sub from public.booking_totals(p_booking);
  if p_approve then
    update bookings set discount_status = 'approved', discount_amount = round(coalesce(sub, 0) * discount_pct, 2),
           discount_decided_by = auth.uid(), discount_decided_at = now(), discount_note = coalesce(nullif(trim(p_note), ''), discount_note)
     where id = p_booking returning * into b;
  else
    update bookings set discount_status = 'rejected', discount_amount = 0, discount_decided_by = auth.uid(), discount_decided_at = now(),
           discount_note = coalesce(nullif(trim(p_note), ''), discount_note)
     where id = p_booking returning * into b;
  end if;
  perform public._event(p_booking, case when p_approve then 'discount_approved' else 'discount_rejected' end, jsonb_build_object('note', p_note));
  return b;
end $$;

-- ---------------------------------------------------------------------
-- Payments (split across methods; each with a reference)
-- ---------------------------------------------------------------------
create or replace function public.add_payment(p_booking uuid, p_method text, p_amount numeric, p_reference text default null)
returns public.booking_payments
language plpgsql security definer set search_path = public as $$
declare b bookings; p booking_payments; v_total numeric; v_paid numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
  if coalesce(p_amount, 0) <= 0 then raise exception 'Enter an amount'; end if;
  select total into v_total from public.booking_totals(p_booking);
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  if v_paid + p_amount > v_total + 0.004 then raise exception 'That is more than the balance due (%)', to_char(v_total - v_paid, 'FM999990.00'); end if;
  insert into booking_payments (booking_id, method, amount, reference) values (p_booking, p_method, round(p_amount, 2), nullif(trim(p_reference), ''))
  returning * into p;
  perform public._event(p_booking, 'payment_added', jsonb_build_object('method', p_method, 'amount', p_amount));
  return p;
end $$;

create or replace function public.remove_payment(p_payment uuid)
returns void language plpgsql security definer set search_path = public as $$
declare p booking_payments; b bookings;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into p from booking_payments where id = p_payment;
  if not found then raise exception 'Payment not found'; end if;
  select * into b from bookings where id = p.booking_id for update;
  if b.status = 'Completed' then raise exception 'This job card is completed and locked. Ask a manager to reopen it.'; end if;
  delete from booking_payments where id = p_payment;
  perform public._event(p.booking_id, 'payment_removed', jsonb_build_object('method', p.method, 'amount', p.amount));
end $$;

-- ---------------------------------------------------------------------
-- Complete the job card: everything resolved and payments equal the total. Tips are recorded here.
-- p_tips: [{"method":"Card","amount":20,"split":{"<technician_id>":12,"<technician_id>":8}}]  (split is optional)
-- ---------------------------------------------------------------------
create or replace function public.complete_booking(p_booking uuid, p_invoice_no text default null, p_tips jsonb default '[]')
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings; v_total numeric; v_paid numeric; tip jsonb; v_amt numeric; v_rows record; v_left numeric; v_n int; v_i int; v_share numeric; v_sum numeric; v_w numeric; v_split jsonb; e record;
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

  delete from booking_tips where booking_id = p_booking and status = 'owed';
  for tip in select * from jsonb_array_elements(coalesce(p_tips, '[]'::jsonb)) loop
    v_amt := round((tip->>'amount')::numeric, 2);
    if v_amt is null or v_amt <= 0 then continue; end if;
    if coalesce(tip->>'method', '') not in ('Card','Bank transfer','Other') then raise exception 'Tip method must be Card, Bank transfer or Other (cash tips are not recorded)'; end if;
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

  update bookings set status = 'Completed', completed_at = now(), external_invoice_no = nullif(trim(p_invoice_no), '')
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'completed', jsonb_build_object('total', v_total, 'invoice', p_invoice_no));
  return b;
end $$;

-- Manager reopens a completed job card (logged). Unpaid tips are cleared and recorded again at completion.
create or replace function public.reopen_booking(p_booking uuid, p_reason text)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a job card' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for reopening'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.status <> 'Completed' then raise exception 'This job card is not completed'; end if;
  if exists (select 1 from booking_tips where booking_id = p_booking and status = 'paid') then raise exception 'Tips for this job were already paid out'; end if;
  if exists (select 1 from booking_refunds where booking_id = p_booking and status = 'approved') then raise exception 'This job has an approved refund and cannot be reopened'; end if;
  delete from booking_tips where booking_id = p_booking;
  update bookings set status = 'Service Done', completed_at = null where id = p_booking returning * into b;
  perform public._event(p_booking, 'reopened', jsonb_build_object('reason', trim(p_reason)));
  return b;
end $$;

-- ---------------------------------------------------------------------
-- Refunds (manager approves; reverses the sale and, optionally, the tip)
-- ---------------------------------------------------------------------
create or replace function public.request_refund(p_booking uuid, p_amount numeric, p_method text, p_reason text, p_reverse_tip boolean default false)
returns public.booking_refunds
language plpgsql security definer set search_path = public as $$
declare b bookings; r booking_refunds; v_paid numeric; v_pending numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.status <> 'Completed' then raise exception 'Refunds are only for completed job cards'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the refund'; end if;
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  select coalesce(sum(amount), 0) into v_pending from booking_refunds where booking_id = p_booking and status in ('requested','approved');
  if coalesce(p_amount, 0) <= 0 or p_amount + v_pending > v_paid + 0.004 then
    raise exception 'The refund cannot be more than what was paid (still refundable: %)', to_char(v_paid - v_pending, 'FM999990.00');
  end if;
  insert into booking_refunds (booking_id, amount, method, reason, reverse_tip) values (p_booking, round(p_amount, 2), p_method, trim(p_reason), coalesce(p_reverse_tip, false))
  returning * into r;
  perform public._event(p_booking, 'refund_requested', jsonb_build_object('amount', p_amount, 'reason', trim(p_reason)));
  return r;
end $$;

create or replace function public.decide_refund(p_refund uuid, p_approve boolean, p_note text default null)
returns public.booking_refunds
language plpgsql security definer set search_path = public as $$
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
    if r.reverse_tip then delete from booking_tips where booking_id = r.booking_id and status = 'owed'; end if;
  else
    update booking_refunds set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = nullif(trim(p_note), '') where id = p_refund returning * into r;
  end if;
  perform public._event(r.booking_id, case when p_approve then 'refund_approved' else 'refund_rejected' end, jsonb_build_object('amount', r.amount));
  return r;
end $$;

-- ---------------------------------------------------------------------
-- Permissions
-- ---------------------------------------------------------------------
revoke execute on function public._event(uuid,text,jsonb), public._discount_recheck(uuid), public._lock_check(public.bookings,text[]) from public, anon, authenticated;
do $$
declare f text;
begin
  foreach f in array array[
    'booking_totals(uuid)', 'add_line(uuid,uuid,int,uuid)', 'confirm_line(uuid,boolean)', 'cancel_line(uuid,text,boolean)',
    'request_discount(uuid,numeric,text,text)', 'decide_discount(uuid,boolean,text)', 'add_payment(uuid,text,numeric,text)',
    'remove_payment(uuid)', 'complete_booking(uuid,text,jsonb)', 'reopen_booking(uuid,text)',
    'request_refund(uuid,numeric,text,text,boolean)', 'decide_refund(uuid,boolean,text)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

alter table public.booking_payments enable row level security;
alter table public.booking_tips     enable row level security;
alter table public.booking_refunds  enable row level security;
drop policy if exists "front desk read" on public.booking_payments;
drop policy if exists "front desk read" on public.booking_refunds;
drop policy if exists "front desk read" on public.booking_tips;
drop policy if exists "technician own"  on public.booking_tips;
create policy "front desk read" on public.booking_payments for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "front desk read" on public.booking_refunds  for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "front desk read" on public.booking_tips     for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "technician own"  on public.booking_tips     for select to authenticated using (public.current_role_name() = 'technician' and technician_id = public.current_tech_id());

revoke all on public.booking_payments, public.booking_tips, public.booking_refunds from anon;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

do $$ begin alter publication supabase_realtime add table public.booking_payments; exception when others then null; end $$;
do $$ begin alter publication supabase_realtime add table public.booking_tips;     exception when others then null; end $$;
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
