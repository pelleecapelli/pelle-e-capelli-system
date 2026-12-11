-- Patch 4: "Blacklisted" flag on customers (free-text reason; warning only).
-- Reception and manager can set it. Only the manager can remove it.
alter table public.customers add column if not exists blacklisted boolean not null default false;
alter table public.customers add column if not exists blacklist_reason text;
alter table public.customers add column if not exists blacklisted_by uuid;
alter table public.customers add column if not exists blacklisted_at timestamptz;

create or replace function public.customers_flag_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.blacklisted := false; new.blacklist_reason := null; new.blacklisted_by := null; new.blacklisted_at := null;
    return new;
  end if;
  if new.blacklisted is distinct from old.blacklisted or new.blacklist_reason is distinct from old.blacklist_reason then
    if new.blacklisted then
      if coalesce(trim(new.blacklist_reason), '') = '' then raise exception 'Give a reason for the blacklist flag'; end if;
      new.blacklist_reason := trim(new.blacklist_reason);
      if not old.blacklisted then new.blacklisted_by := auth.uid(); new.blacklisted_at := now(); end if;
    else
      if public.current_role_name() is distinct from 'manager' then raise exception 'Only the manager can remove the blacklist flag'; end if;
      new.blacklist_reason := null; new.blacklisted_by := null; new.blacklisted_at := null;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists customers_flag_guard on public.customers;
create trigger customers_flag_guard before insert or update on public.customers for each row execute function public.customers_flag_guard();

-- The flag and notes for the customer of one booking; technicians get it only for bookings they work on.
create or replace function public.booking_customer_flag(p_booking uuid)
returns table (blacklisted boolean, blacklist_reason text, notes text)
language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_tech uuid := public.current_tech_id();
begin
  if v_role is null then return; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech) then return; end if;
  return query select c.blacklisted, c.blacklist_reason, c.notes from bookings b join customers c on c.id = b.customer_id where b.id = p_booking;
end $$;
revoke all on function public.booking_customer_flag(uuid) from public;
grant execute on function public.booking_customer_flag(uuid) to authenticated;
