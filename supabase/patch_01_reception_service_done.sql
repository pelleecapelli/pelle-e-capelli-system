-- Patch 1: reception / manager can mark a service as done when the technician has not.
-- Run once in Supabase → SQL Editor. Safe to run again.

create or replace function public.set_booking_status(p_id uuid, p_status text, p_reason text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_b bookings; v_mine boolean; v_late int;
begin
  select * into v_b from bookings where id = p_id for update;
  if not found then raise exception 'Booking not found'; end if;
  v_mine := v_role = 'technician' and exists (select 1 from booking_lines l where l.booking_id = p_id and l.technician_id = public.current_tech_id());

  if v_role in ('reception','manager') then
    if p_status = 'Arrived' then
      if v_b.status <> 'Confirmed' then raise exception 'Only a Confirmed booking can be marked Arrived'; end if;
      if v_b.location = 'HS' then raise exception 'Home service bookings start when the technician arrives'; end if;
      update bookings set status = 'Arrived', arrived_at = now(), arrived_by = auth.uid() where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind) values (p_id, 'arrived');
    elsif p_status = 'Confirmed' then
      if v_b.status <> 'Arrived' or v_b.started_at is not null then
        if v_role <> 'manager' or v_b.status not in ('In Progress','Arrived') then
          raise exception 'Arrival can only be undone before the technician has started';
        end if;
      end if;
      update bookings set status = 'Confirmed', arrived_at = null, arrived_by = null, started_at = null where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind) values (p_id, 'arrival_undone');
    elsif p_status in ('Cancelled','No Show') then
      if v_b.status not in ('Confirmed','Arrived') and not (v_role = 'manager' and v_b.status = 'In Progress') then
        raise exception 'This booking can no longer be cancelled';
      end if;
      if p_status = 'Cancelled' and coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the cancellation'; end if;
      select late_change_hours into v_late from settings where id = 1;
      update bookings set status = p_status where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind, detail) values (p_id, lower(replace(p_status, ' ', '_')), jsonb_build_object('reason', p_reason));
      if p_status = 'Cancelled' and now() > v_b.start_at - make_interval(hours => v_late) then
        insert into booking_events (booking_id, kind, detail) values (p_id, 'late_change', jsonb_build_object('action', 'cancelled'));
      end if;
    elsif p_status = 'Service Done' then
      -- reception/manager can mark the service done when the technician has not (recorded in the log)
      if not (v_b.status in ('Arrived','In Progress') or (v_b.location = 'HS' and v_b.status = 'Confirmed')) then
        raise exception 'The service can only be marked done after the customer has arrived';
      end if;
      update bookings set status = 'Service Done', done_at = now(), started_at = coalesce(started_at, now()) where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind, detail) values (p_id, 'service_done', jsonb_build_object('by', 'front_desk', 'note', p_reason));
    elsif p_status = 'In Progress' then
      raise exception 'The technician starts the service';
    else
      raise exception 'Unsupported status change';
    end if;
  elsif v_mine then
    if p_status = 'In Progress' then
      if not ((v_b.location = 'IS' and v_b.status = 'Arrived') or (v_b.location = 'HS' and v_b.status = 'Confirmed')) then
        raise exception 'This booking is not ready to start';
      end if;
      update bookings set status = 'In Progress', started_at = now() where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind) values (p_id, 'started');
    elsif p_status = 'Service Done' then
      if v_b.status <> 'In Progress' then raise exception 'Start the service first'; end if;
      update bookings set status = 'Service Done', done_at = now() where id = p_id returning * into v_b;
      insert into booking_events (booking_id, kind) values (p_id, 'service_done');
    else
      raise exception 'Not allowed' using errcode = '42501';
    end if;
  else
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return v_b;
end $$;

grant execute on function public.set_booking_status(uuid,text,text) to authenticated;
