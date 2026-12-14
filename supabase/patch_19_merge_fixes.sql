-- Patch 19: customer merge fixes. Safe to run more than once.
--  1. a merge writes ONE audit line ("Merged customers") instead of three
--  2. a blacklist flag on the removed customer is copied to the kept one
--  3. the removed phone number stays on the kept customer, so searching it (and booking with it) finds the same person

-- 3. other numbers of a customer
create table if not exists public.customer_phones (
  phone_norm  text primary key,
  phone       text not null,
  customer_id uuid not null references public.customers(id) on delete cascade,
  created_at  timestamptz not null default now()
);
create index if not exists customer_phones_customer_idx on public.customer_phones (customer_id);
alter table public.customer_phones enable row level security;
drop policy if exists "front desk read" on public.customer_phones;
create policy "front desk read" on public.customer_phones for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
grant select on public.customer_phones to authenticated;
grant all on public.customer_phones to service_role;

-- a booking made with an old number lands on the kept customer instead of creating a duplicate:
-- the number is swapped for the kept customer's main number before the insert, so the existing "on conflict (phone_norm)" in create_booking picks the existing row
create or replace function public.customers_alias_redirect() returns trigger
language plpgsql security definer set search_path = public as $$
declare main text;
begin
  select c.phone_norm into main from customer_phones a join customers c on c.id = a.customer_id where a.phone_norm = new.phone_norm;
  if main is not null then new.phone_norm := main; end if;
  return new;
end $$;
drop trigger if exists a_customers_alias_redirect on public.customers;
create trigger a_customers_alias_redirect before insert on public.customers for each row execute function public.customers_alias_redirect();

-- 1. the audit trigger stays quiet while a merge is running (the merge writes its own line)
create or replace function public._audit_row() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb; k text; d jsonb := '{}'::jsonb; area text; label text; row_ jsonb;
begin
  if current_setting('app.merging', true) = '1' then return case when TG_OP = 'DELETE' then old else new end; end if;
  area := case TG_TABLE_NAME when 'customers' then 'customers' else 'setup' end;
  row_ := to_jsonb(case when TG_OP = 'DELETE' then old else new end);
  label := coalesce(row_->>'name', row_->>'salon_name', row_->>'code', row_->>'effective_from', TG_TABLE_NAME);
  if TG_OP = 'UPDATE' then
    o := to_jsonb(old); n := to_jsonb(new);
    for k in select jsonb_object_keys(n) loop
      if k in ('logo','created_at') then
        if o->k is distinct from n->k and k = 'logo' then d := d || jsonb_build_object('logo', jsonb_build_array('', 'changed')); end if;
      elsif o->k is distinct from n->k then
        d := d || jsonb_build_object(k, jsonb_build_array(left(coalesce(o->>k, ''), 80), left(coalesce(n->>k, ''), 80)));
      end if;
    end loop;
    if d = '{}'::jsonb then return new; end if;
  end if;
  perform public._audit(area, lower(TG_OP) || ' ' || TG_TABLE_NAME, jsonb_build_object('item', label, 'changes', d));
  return case when TG_OP = 'DELETE' then old else new end;
end $$;

create or replace function public.merge_customers(p_keep uuid, p_remove uuid) returns int
language plpgsql security definer set search_path = public as $$
declare k customers; r customers; n int; flagged boolean := false;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can merge customers' using errcode = '42501'; end if;
  if p_keep = p_remove then raise exception 'Choose two different customers'; end if;
  select * into k from customers where id = p_keep for update; select * into r from customers where id = p_remove for update;
  if k.id is null or r.id is null then raise exception 'Customer not found'; end if;
  perform set_config('app.merging', '1', true);          -- this transaction only
  update bookings set customer_id = k.id, customer_name = k.name where customer_id = r.id;
  get diagnostics n = row_count;
  update customers set notes = trim(both E'\n' from coalesce(notes || E'\n', '') || 'Also used: ' || r.phone || ' (' || r.name || ')'),
                       email = coalesce(email, r.email), birthday = coalesce(birthday, r.birthday), address = coalesce(address, r.address)
   where id = k.id;
  if r.blacklisted and not k.blacklisted then            -- the flag must not disappear with the duplicate
    update customers set blacklisted = true, blacklist_reason = coalesce(nullif(trim(r.blacklist_reason), ''), 'Blacklisted (merged from ' || r.name || ')') where id = k.id;
    flagged := true;
  end if;
  update customer_phones set customer_id = k.id where customer_id = r.id;   -- numbers the removed customer already carried
  insert into customer_phones (phone_norm, phone, customer_id) values (r.phone_norm, r.phone, k.id) on conflict (phone_norm) do update set customer_id = k.id;
  delete from customers where id = r.id;
  perform public._audit('customers', 'merged customers', jsonb_build_object('item', k.name, 'merged', r.name, 'removed_phone', r.phone, 'bookings_moved', n)
                        || case when flagged then jsonb_build_object('blacklist', 'copied') else '{}'::jsonb end);
  return n;
end $$;
grant execute on function public.merge_customers(uuid, uuid) to authenticated;
