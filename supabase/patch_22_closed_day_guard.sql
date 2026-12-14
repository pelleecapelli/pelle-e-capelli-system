-- Patch 22: nothing can be added to a day that has already been closed. Safe to run more than once.
-- Without this, a card completed or a refund approved after "Close the day" would be missing from the closed snapshot.
-- To change a closed day, a manager first reopens it (Close the day -> Reopen).

create or replace function public._day_is_closed(p_ts timestamptz)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.daily_closes where day = (p_ts at time zone 'Asia/Dubai')::date)
$$;

create or replace function public._closed_day_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_ts timestamptz;
begin
  if TG_TABLE_NAME = 'bookings' then
    if TG_OP = 'INSERT' then v_ts := new.start_at;
    elsif new.start_at is distinct from old.start_at then v_ts := new.start_at;
    end if;
    if v_ts is not null and public._day_is_closed(v_ts) then
      raise exception 'That day is closed. Ask a manager to reopen the day first (Close the day, then Reopen)';
    end if;
    if TG_OP = 'UPDATE' and new.status = 'Completed' and old.status <> 'Completed' and public._day_is_closed(now()) then
      raise exception 'Today is closed, so a job card cannot be completed now. Ask a manager to reopen the day first (Close the day, then Reopen)';
    end if;
  elsif TG_TABLE_NAME = 'booking_refunds' then
    if (TG_OP = 'INSERT' or (new.status = 'approved' and old.status is distinct from 'approved')) and public._day_is_closed(now()) then
      raise exception 'Today is closed, so a refund cannot be requested or approved now. Ask a manager to reopen the day first (Close the day, then Reopen)';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_closed_day_guard on public.bookings;
create trigger trg_closed_day_guard before insert or update on public.bookings
  for each row execute function public._closed_day_guard();
drop trigger if exists trg_closed_day_guard on public.booking_refunds;
create trigger trg_closed_day_guard before insert or update on public.booking_refunds
  for each row execute function public._closed_day_guard();

-- Part 2: signed-out visitors (the anon role) can no longer call any of the database functions.
-- Each function already refused them from inside, but a locked door is better than a refusal behind an open one.
-- Signed-in staff keep exactly the access they have now; the website never calls a function before login.
do $$
declare f record; v_auth boolean;
begin
  for f in
    select p.oid, p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef and p.prokind = 'f'
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')   -- not part of an extension
  loop
    v_auth := to_regrole('authenticated') is not null and has_function_privilege('authenticated', f.oid, 'execute');
    execute format('revoke execute on function %s from public', f.sig);
    if to_regrole('anon') is not null then execute format('revoke execute on function %s from anon', f.sig); end if;
    if v_auth then execute format('grant execute on function %s to authenticated', f.sig); end if;
    if to_regrole('service_role') is not null then execute format('grant execute on function %s to service_role', f.sig); end if;
  end loop;
  -- functions created by later patches start without access for signed-out visitors too
  begin
    execute 'alter default privileges in schema public revoke execute on functions from public';
    if to_regrole('anon') is not null then execute 'alter default privileges in schema public revoke execute on functions from anon'; end if;
  exception when others then
    raise notice 'Could not change the default function privileges (%). Run checks/rls_check.sql after each patch instead.', sqlerrm;
  end;
end $$;
