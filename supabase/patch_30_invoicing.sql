-- Patch 30: invoicing. The system issues numbered tax invoices and credit notes (frozen snapshots, never edited).
-- Also revokes sign-out access to internal helper functions.

alter table public.settings add column if not exists salon_address text not null default 'Khalifa City, Abu Dhabi, United Arab Emirates';

create table if not exists public.invoice_counters (
  kind text not null, year int not null, last int not null default 0, primary key (kind, year)
);
alter table public.invoice_counters enable row level security;

create table if not exists public.invoices (
  id          uuid primary key default gen_random_uuid(),
  number      text not null unique,
  kind        text not null check (kind in ('invoice', 'credit_note')),
  booking_id  uuid not null references public.bookings(id),
  original_id uuid references public.invoices(id),
  credited_by uuid references public.invoices(id),
  issued_at   timestamptz not null default now(),
  issued_by   uuid,
  reason      text,
  total       numeric not null,
  data        jsonb not null
);
create index if not exists invoices_booking_idx on public.invoices (booking_id);
create unique index if not exists invoices_one_current on public.invoices (booking_id) where kind = 'invoice' and credited_by is null;
alter table public.invoices enable row level security;
drop policy if exists "front desk and owner read invoices" on public.invoices;
create policy "front desk and owner read invoices" on public.invoices for select to authenticated
  using (public.is_front_desk() or public.current_role_name() = 'owner');
grant select on public.invoices to authenticated;

-- an issued document is never edited or deleted; the only change allowed is marking an invoice as credited
create or replace function public._invoices_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'An issued invoice or credit note cannot be deleted'; end if;
  if (to_jsonb(new) - 'credited_by') is distinct from (to_jsonb(old) - 'credited_by') or old.credited_by is not null then
    raise exception 'An issued invoice or credit note cannot be changed';
  end if;
  return new;
end $$;
drop trigger if exists trg_invoices_immutable on public.invoices;
create trigger trg_invoices_immutable before update or delete on public.invoices for each row execute function public._invoices_immutable();

create or replace function public._next_doc_no(p_kind text) returns text language plpgsql security definer set search_path = public as $$
declare v_year int := extract(year from (now() at time zone 'Asia/Dubai'))::int; v_n int;
begin
  insert into invoice_counters (kind, year, last) values (p_kind, v_year, 1)
  on conflict (kind, year) do update set last = invoice_counters.last + 1 returning last into v_n;
  return case when p_kind = 'invoice' then 'PC-INV-' else 'PC-CN-' end || v_year || '-' || lpad(v_n::text, 6, '0');
end $$;

create or replace function public._insert_doc(p_kind text, b bookings, p_original uuid, p_reason text, p_data jsonb, p_total numeric)
returns invoices language plpgsql security definer set search_path = public as $$
declare d invoices;
begin
  insert into invoices (number, kind, booking_id, original_id, issued_by, reason, total, data)
  values (public._next_doc_no(p_kind), p_kind, b.id, p_original, auth.uid(), p_reason, p_total, p_data)
  returning * into d;
  return d;
end $$;

-- the frozen content of an invoice: seller, customer, lines (discount and VAT per line), totals, payments
create or replace function public._invoice_snapshot(p_booking uuid, p_name text, p_company text, p_trn text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare b bookings; s settings; t record; l record; v_lines jsonb := '[]'::jsonb; v_n int; v_i int := 0; v_disc_left numeric; v_vat_left numeric;
        v_gross numeric; v_d numeric; v_tx numeric; v_v numeric; v_sub numeric;
begin
  select * into b from bookings where id = p_booking;
  select * into s from settings where id = 1;
  select * into t from public.booking_totals(p_booking);
  select count(*) into v_n from booking_lines where booking_id = p_booking and status = 'active' and confirmed;
  v_disc_left := t.discount; v_vat_left := t.vat; v_sub := t.subtotal;
  for l in select * from booking_lines where booking_id = p_booking and status = 'active' and confirmed order by group_no, start_at, id loop
    v_i := v_i + 1; v_gross := round(l.price * l.qty, 2);
    v_d := case when v_i = v_n then v_disc_left when v_sub = 0 then 0 else round(v_gross / v_sub * t.discount, 2) end;
    v_tx := v_gross - v_d;
    v_v := case when v_i = v_n then v_vat_left else round(v_tx * b.vat_rate, 2) end;
    v_disc_left := v_disc_left - v_d; v_vat_left := v_vat_left - v_v;
    v_lines := v_lines || jsonb_build_object('description', l.name, 'qty', l.qty, 'unit_price', l.price, 'gross', v_gross, 'discount', v_d, 'taxable', v_tx, 'vat_rate', b.vat_rate, 'vat', v_v, 'total', v_tx + v_v);
  end loop;
  return jsonb_build_object(
    'type', 'invoice',
    'seller', jsonb_build_object('name', s.salon_name, 'trn', s.trn, 'address', s.salon_address),
    'customer', b.customer_name,
    'bill_to', jsonb_build_object('name', coalesce(nullif(trim(p_company), ''), nullif(trim(p_name), ''), b.customer_name), 'company', nullif(trim(p_company), ''), 'trn', nullif(trim(p_trn), '')),
    'job_ref', b.ref,
    'supply_date', ((coalesce(b.done_at, now())) at time zone 'Asia/Dubai')::date,
    'issue_date', (now() at time zone 'Asia/Dubai')::date,
    'vat_rate', b.vat_rate,
    'lines', v_lines,
    'totals', jsonb_build_object('subtotal', t.subtotal, 'discount', t.discount, 'taxable', t.subtotal - t.discount, 'vat', t.vat, 'total', t.total),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('method', method, 'amount', amount) order by created_at) from booking_payments where booking_id = p_booking), '[]'::jsonb));
end $$;

-- same money, lines and customer details (dates and payments are ignored)
create or replace function public._invoice_same(a jsonb, b jsonb) returns boolean language sql immutable as $$
  select (a->'lines') = (b->'lines') and (a->'totals') = (b->'totals') and (a->'bill_to') = (b->'bill_to')
$$;

create or replace function public._neg(p_lines jsonb) returns jsonb language sql immutable as $$
  select coalesce(jsonb_agg(
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(e, '{gross}', to_jsonb(-(e->>'gross')::numeric)), '{discount}', to_jsonb(-(e->>'discount')::numeric)),
      '{taxable}', to_jsonb(-(e->>'taxable')::numeric)), '{vat}', to_jsonb(-(e->>'vat')::numeric)), '{total}', to_jsonb(-(e->>'total')::numeric)) order by ord), '[]'::jsonb)
  from jsonb_array_elements(p_lines) with ordinality as x(e, ord)
$$;

-- full credit note that cancels an invoice
create or replace function public._issue_credit_note(p_inv invoices, p_reason text, p_amount numeric)
returns invoices language plpgsql security definer set search_path = public as $$
declare b bookings; cn invoices; d jsonb := p_inv.data; v_tot jsonb;
begin
  select * into b from bookings where id = p_inv.booking_id;
  v_tot := jsonb_build_object('subtotal', -(d->'totals'->>'subtotal')::numeric, 'discount', -(d->'totals'->>'discount')::numeric,
                              'taxable', -(d->'totals'->>'taxable')::numeric, 'vat', -(d->'totals'->>'vat')::numeric, 'total', -(d->'totals'->>'total')::numeric);
  d := d || jsonb_build_object('type', 'credit_note', 'original_number', p_inv.number, 'original_date', p_inv.issued_at at time zone 'Asia/Dubai',
                               'reason', p_reason, 'issue_date', (now() at time zone 'Asia/Dubai')::date,
                               'lines', public._neg(d->'lines'), 'totals', v_tot, 'payments', '[]'::jsonb);
  cn := public._insert_doc('credit_note', b, p_inv.id, p_reason, d, -p_inv.total);
  update invoices set credited_by = cn.id where id = p_inv.id;
  return cn;
end $$;

-- credit note for an approved refund: full refund cancels the invoice, a partial refund issues a credit note for that amount only
create or replace function public._credit_for_refund(r booking_refunds) returns void language plpgsql security definer set search_path = public as $$
declare v_inv invoices; b bookings; d jsonb; v_tx numeric; v_vat numeric; v_rate numeric; v_reason text := 'Refund: ' || coalesce(r.reason, '');
begin
  select * into v_inv from invoices where booking_id = r.booking_id and kind = 'invoice' and credited_by is null order by issued_at desc limit 1;
  if not found then return; end if;                                 -- old job cards completed before invoicing have no invoice
  if r.amount >= v_inv.total - 0.004 then
    perform public._issue_credit_note(v_inv, v_reason, r.amount);
  else
    select * into b from bookings where id = r.booking_id;
    v_rate := coalesce((v_inv.data->>'vat_rate')::numeric, 0);
    v_tx := round(r.amount / (1 + v_rate), 2); v_vat := r.amount - v_tx;
    d := v_inv.data || jsonb_build_object('type', 'credit_note', 'original_number', v_inv.number, 'original_date', v_inv.issued_at at time zone 'Asia/Dubai',
          'reason', v_reason, 'issue_date', (now() at time zone 'Asia/Dubai')::date, 'payments', '[]'::jsonb,
          'lines', jsonb_build_array(jsonb_build_object('description', 'Refund / price adjustment', 'qty', 1, 'unit_price', -v_tx, 'gross', -v_tx, 'discount', 0, 'taxable', -v_tx, 'vat_rate', v_rate, 'vat', -v_vat, 'total', -r.amount)),
          'totals', jsonb_build_object('subtotal', -v_tx, 'discount', 0, 'taxable', -v_tx, 'vat', -v_vat, 'total', -r.amount));
    perform public._insert_doc('credit_note', b, v_inv.id, v_reason, d, -r.amount);
  end if;
end $$;

drop function if exists public.complete_booking(uuid, text, jsonb, numeric, boolean);

CREATE OR REPLACE FUNCTION public.complete_booking(p_booking uuid, p_tips jsonb DEFAULT '[]'::jsonb, p_bill_to_name text DEFAULT NULL::text, p_bill_to_company text DEFAULT NULL::text, p_bill_to_trn text DEFAULT NULL::text)
 RETURNS bookings
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_key text; v_inv text; v_cur invoices; v_snap jsonb; v_newdoc invoices; v_cn invoices; v_trn text; v_btrn text := nullif(regexp_replace(coalesce(p_bill_to_trn, ''), '\s', '', 'g'), ''); v_other record; b bookings; v_total numeric; v_paid numeric; tip jsonb; v_amt numeric; v_rows record; v_left numeric; v_n int; v_i int; v_share numeric; v_sum numeric; v_w numeric; v_split jsonb; e record;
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

  -- invoicing (Patch 30): the system issues the tax invoice
  select nullif(trim(trn), '') into v_trn from public.settings where id = 1;
  if v_trn is null then raise exception 'The salon TRN is not set. A manager must enter it in Setup (Salon) before invoices can be issued'; end if;
  if v_btrn is not null and v_btrn !~ '^[0-9]{15}$' then raise exception 'The customer TRN must be 15 digits'; end if;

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

  -- issue the invoice (or keep / replace the one already issued)
  v_snap := public._invoice_snapshot(p_booking, p_bill_to_name, p_bill_to_company, v_btrn);
  select * into v_cur from invoices where booking_id = p_booking and kind = 'invoice' and credited_by is null order by issued_at desc limit 1;
  if found and public._invoice_same(v_cur.data, v_snap) then
    v_inv := v_cur.number;                         -- nothing changed: the invoice already issued stays valid
  else
    if found then
      v_cn := public._issue_credit_note(v_cur, 'Amounts changed after the job card was reopened', null);
    end if;
    v_newdoc := public._insert_doc('invoice', b, null, null, v_snap, v_total);
    v_inv := v_newdoc.number;
  end if;

  update bookings set status = 'Completed', completed_at = now(), external_invoice_no = null, pos_total = null, invoice_pending = false
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'completed', jsonb_build_object('total', v_total, 'invoice', v_inv, 'credit_note', v_cn.number));
  return b;
end $function$
;

CREATE OR REPLACE FUNCTION public.decide_refund(p_refund uuid, p_approve boolean, p_note text DEFAULT NULL::text)
 RETURNS booking_refunds
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
    perform public._credit_for_refund(r);
    if r.reverse_tip then delete from booking_tips where booking_id = r.booking_id and status = 'owed'; end if;
  else
    update booking_refunds set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = nullif(trim(p_note), '') where id = p_refund returning * into r;
  end if;
  perform public._event(r.booking_id, case when p_approve then 'refund_approved' else 'refund_rejected' end, jsonb_build_object('amount', r.amount));
  return r;
end $function$;


-- internal helpers are not for signed-out visitors or direct calls
revoke execute on function public._next_doc_no(text), public._insert_doc(text, bookings, uuid, text, jsonb, numeric), public._invoice_snapshot(uuid, text, text, text),
  public._invoice_same(jsonb, jsonb), public._neg(jsonb), public._issue_credit_note(invoices, text, numeric), public._credit_for_refund(booking_refunds) from public, anon, authenticated;
revoke execute on function public.complete_booking(uuid, jsonb, text, text, text), public.decide_refund(uuid, boolean, text) from public, anon;
grant execute on function public.complete_booking(uuid, jsonb, text, text, text), public.decide_refund(uuid, boolean, text) to authenticated;
revoke execute on function public._check_method(), public._invoice_key(text), public._lines_recheck(), public.normalize_phone(text) from public, anon;
grant execute on function public.normalize_phone(text) to authenticated;

insert into public.patch_log (patch, name) values (30, 'Invoicing') on conflict (patch) do nothing;
