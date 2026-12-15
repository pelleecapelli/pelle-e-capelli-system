-- Patch 26: a service that a technician has already started cannot be moved to someone else while the job is running
create or replace function public._reassign_line(p_line uuid, p_tech uuid, p_reason text, p_manager boolean)
returns void language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings; t technicians; v_buffer int; v_hs boolean; v_from text; v_from_name text;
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
  select name into v_from_name from technicians where id = l.technician_id;
  if b.status in ('In Progress','Service Done') and l.tech_started_at is not null then raise exception '% has already started this service, so it cannot be moved to someone else', coalesce(v_from_name, 'The technician'); end if;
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

revoke execute on function public._reassign_line(uuid, uuid, text, boolean) from public, anon, authenticated;

insert into public.patch_log (patch, name) values (26, 'Reassign blocked after start') on conflict (patch) do nothing;
