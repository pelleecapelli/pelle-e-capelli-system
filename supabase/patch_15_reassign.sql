-- Patch 15: reassign a service to another technician, bulk reassign, and a guard on deactivating staff.
-- Run Patch 14 first. Safe to run more than once.
create or replace function public._reassign_line(p_line uuid, p_tech uuid, p_reason text, p_manager boolean)
returns void language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings; t technicians; v_buffer int; v_hs boolean; v_from text;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the change'; end if;
  select * into l from booking_lines where id = p_line for update;
  if not found then raise exception 'Service line not found'; end if;
  if l.status <> 'active' then raise exception 'This service line was cancelled'; end if;
  select * into b from bookings where id = l.booking_id for update;
  if b.status in ('Cancelled','No Show') then raise exception 'This booking is % and cannot be changed', b.status; end if;
  if b.status = 'Completed' then
    if not p_manager then raise exception 'Only a manager can change a completed job card'; end if;
    if exists (select 1 from daily_closes where day = (coalesce(b.completed_at, b.start_at) at time zone 'Asia/Dubai')::date) then
      raise exception 'This day is closed. Reopen the day first'; end if;
    if exists (select 1 from booking_tips where booking_id = b.id) then raise exception 'Tips were already recorded for this job. Reopen the job card first'; end if;
  end if;
  if l.technician_id = p_tech then raise exception 'That technician already has this service'; end if;
  select * into t from technicians where id = p_tech;
  if not found or not t.active then raise exception 'Technician not available'; end if;
  if not exists (select 1 from technician_services ts where ts.technician_id = p_tech and ts.service_id = l.service_id) then raise exception '% is not set up for %', t.name, l.name; end if;
  if not public.works_on(p_tech, (l.start_at at time zone 'Asia/Dubai')::date) then raise exception '% is not working on that day', t.name; end if;
  v_hs := b.location = 'HS';
  if v_hs and not t.does_home then raise exception '% does not do home service', t.name; end if;
  select name into v_from from technicians where id = l.technician_id;
  select buffer_minutes into v_buffer from settings where id = 1;
  update booking_lines set technician_id = p_tech where id = p_line;
  begin
    delete from booking_blocks where booking_id = b.id;
    insert into booking_blocks (booking_id, technician_id, block_start, block_end, active)
    select b.id, technician_id,
           min(start_at) - make_interval(mins => case when v_hs then b.travel_mins else 0 end),
           max(end_at) + make_interval(mins => case when v_hs then b.travel_mins else v_buffer end), true
      from booking_lines where booking_id = b.id and status = 'active' group by technician_id;
  exception when exclusion_violation then
    raise exception '% is already booked at that time', t.name;
  end;
  perform public._event(b.id, 'reassigned', jsonb_build_object('service', l.name, 'from', v_from, 'to', t.name, 'reason', trim(p_reason)));
  perform public._audit('jobs', 'reassigned service', jsonb_build_object('item', b.ref, 'service', l.name, 'from', v_from, 'to', t.name, 'reason', trim(p_reason)));
end $$;

create or replace function public.reassign_line(p_line uuid, p_tech uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  perform public._reassign_line(p_line, p_tech, p_reason, public.current_role_name() = 'manager');
end $$;

-- upcoming lines (not yet done) of one technician
create or replace function public._upcoming_lines(p_tech uuid) returns setof public.booking_lines
language sql stable security definer set search_path = public as $$
  select l.* from booking_lines l join bookings b on b.id = l.booking_id
   where l.technician_id = p_tech and l.status = 'active' and l.start_at >= now() and b.status in ('Confirmed','Arrived')
$$;

create or replace function public.reassign_upcoming(p_from uuid, p_to uuid, p_reason text)
returns int language plpgsql security definer set search_path = public as $$
declare r booking_lines; n int := 0; v_ref text;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  for r in select * from public._upcoming_lines(p_from) order by start_at loop
    select ref into v_ref from bookings where id = r.booking_id;
    begin
      perform public._reassign_line(r.id, p_to, p_reason, public.current_role_name() = 'manager');
    exception when others then
      raise exception '%: %', v_ref, sqlerrm;
    end;
    n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.staff_open_work(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_tech uuid;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Not allowed' using errcode = '42501'; end if;
  select technician_id into v_tech from profiles where user_id = p_user;
  if v_tech is null then return jsonb_build_object('technician_id', null, 'lines', 0, 'tips_owed', 0, 'payouts_unsigned', 0); end if;
  return jsonb_build_object('technician_id', v_tech,
    'lines', (select count(*) from public._upcoming_lines(v_tech)),
    'tips_owed', coalesce((select sum(amount) from booking_tips where technician_id = v_tech and status = 'owed'), 0),
    'payouts_unsigned', (select count(*) from tip_payouts where technician_id = v_tech and signed_at is null));
end $$;

-- a technician with upcoming work cannot be switched off until it is reassigned
create or replace function public._block_deactivate() returns trigger
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if old.active and not new.active and old.technician_id is not null then
    select count(*) into n from public._upcoming_lines(old.technician_id);
    if n > 0 then raise exception '% upcoming service(s) must be reassigned before this account is switched off', n; end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_block_deactivate on public.profiles;
create trigger trg_block_deactivate before update on public.profiles for each row execute function public._block_deactivate();

grant execute on function public.reassign_line(uuid, uuid, text), public.reassign_upcoming(uuid, uuid, text), public.staff_open_work(uuid) to authenticated;
revoke execute on function public._reassign_line(uuid, uuid, text, boolean), public._upcoming_lines(uuid), public._block_deactivate() from public, anon, authenticated;
