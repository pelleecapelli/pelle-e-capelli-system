-- Patch 37: the database itself now refuses bookings the screen should never allow.
--   * a start time outside opening hours, or a booking that would end after closing time (salon bookings)
--   * a closed weekday (Setup -> closed weekdays)
--   * a day that has already passed (a manager may still record one)
--   * a mobile number that is not 9 to 15 digits
--   * a service with no technician chosen (friendly message instead of a database error)
-- Existing bookings are not touched; the rules apply when a booking is created or its time is changed. Safe to run twice.

create or replace function public._tr_booking_time() returns trigger language plpgsql security definer set search_path = public as $$
declare s settings; d date; t_start time; t_end time; today date := (now() at time zone 'Asia/Dubai')::date;
begin
  if tg_op = 'UPDATE' and new.start_at = old.start_at and new.end_at = old.end_at then return new; end if;
  -- only a booking that has not started yet (an extra added during the visit may run past closing time)
  if new.status <> 'Confirmed' then return new; end if;
  select * into s from settings where id = 1;
  d := (new.start_at at time zone 'Asia/Dubai')::date;
  t_start := (new.start_at at time zone 'Asia/Dubai')::time;
  if extract(dow from d)::int = any (coalesce(s.closed_weekdays, '{}')) then
    raise exception 'The salon is closed on that day';
  end if;
  if d < today and coalesce(public.current_role_name(), '') <> 'manager' then
    raise exception 'That day has already passed. Ask a manager to record it';
  end if;
  if t_start < s.open_time or t_start >= s.close_time then
    raise exception 'That time is outside opening hours (% to %)', to_char(s.open_time, 'HH24:MI'), to_char(s.close_time, 'HH24:MI');
  end if;
  if new.location = 'IS' and new.end_at > new.start_at + interval '1 minute' then
    t_end := (new.end_at at time zone 'Asia/Dubai')::time;
    if (new.end_at at time zone 'Asia/Dubai')::date = d and t_end > s.close_time then
      raise exception 'The services would end at %, after closing time (%)', to_char(t_end, 'HH24:MI'), to_char(s.close_time, 'HH24:MI');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists booking_time_rules on public.bookings;
create trigger booking_time_rules before insert or update of start_at, end_at on public.bookings
  for each row execute function public._tr_booking_time();

create or replace function public._tr_customer_phone() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.phone_norm, '') !~ '^[0-9]{9,15}$' then
    raise exception 'Enter a valid mobile number (9 to 15 digits)';
  end if;
  return new;
end $$;
drop trigger if exists customer_phone_rules on public.customers;
create trigger customer_phone_rules before insert or update of phone_norm on public.customers
  for each row execute function public._tr_customer_phone();

create or replace function public._tr_line_needs_tech() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.technician_id is null then raise exception 'Choose a technician for %', new.name; end if;
  return new;
end $$;
drop trigger if exists line_needs_technician on public.booking_lines;
create trigger line_needs_technician before insert on public.booking_lines
  for each row execute function public._tr_line_needs_tech();

-- "customer is done" tells reception when an extra is still waiting for confirmation
create or replace function public._tr_notify_ready() returns trigger language plpgsql security definer set search_path = public as $$
declare v_total numeric; v_pending int;
begin
  select total into v_total from booking_totals(new.id);
  select count(*) into v_pending from booking_lines where booking_id = new.id and status = 'active' and not confirmed;
  perform _notify(array['reception'], 'ready', new.customer_name || ' is done',
    'All technicians finished · ' || new.ref || coalesce(' · AED ' || to_char(v_total, 'FM999990.00'), '') ||
    case when v_pending > 0 then ' · ' || v_pending || ' extra(s) waiting for you to confirm' else '' end,
    '#/jobcards/' || new.id, new.id);
  return new;
end $$;
revoke execute on function public._tr_booking_time(), public._tr_customer_phone(), public._tr_line_needs_tech(), public._tr_notify_ready() from public, anon, authenticated;

insert into public.patch_log (patch, name) values (37, 'Booking rules: hours, closed days, past days, phone, technician') on conflict (patch) do nothing;
notify pgrst, 'reload schema';
