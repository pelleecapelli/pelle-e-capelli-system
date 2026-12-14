-- Patch 12: a job card of a closed day cannot be reopened until the day itself is reopened (Close the day -> Reopen).
-- Safe to run more than once.
create or replace function public.reopen_booking(p_booking uuid, p_reason text)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a job card' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for reopening'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.status <> 'Completed' then raise exception 'This job card is not completed'; end if;
  if exists (select 1 from daily_closes where day = (coalesce(b.completed_at, b.start_at) at time zone 'Asia/Dubai')::date) then
    raise exception 'This day is closed. Reopen the day first (Close the day -> Reopen), then reopen the job card';
  end if;
  if exists (select 1 from booking_tips where booking_id = p_booking and status = 'paid') then raise exception 'Tips for this job were already paid out'; end if;
  if exists (select 1 from booking_refunds where booking_id = p_booking and status = 'approved') then raise exception 'This job has an approved refund and cannot be reopened'; end if;
  delete from booking_tips where booking_id = p_booking;
  update bookings set status = 'Service Done', completed_at = null where id = p_booking returning * into b;
  perform public._event(p_booking, 'reopened', jsonb_build_object('reason', trim(p_reason)));
  return b;
end $$;
