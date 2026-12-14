-- Patch 16: cash count when closing a day, reasons for reopening, everything written to the audit log.
-- Run Patch 14 first. Safe to run more than once.
alter table public.daily_closes
  add column if not exists cash_expected numeric(10,2),
  add column if not exists cash_counted  numeric(10,2),
  add column if not exists cash_diff     numeric(10,2),
  add column if not exists cash_reason   text;

drop function if exists public.close_day(date, text);
create or replace function public.close_day(p_day date, p_note text default null, p_counted numeric default null, p_cash_reason text default null)
returns public.daily_closes
language plpgsql security definer set search_path = public as $$
declare s jsonb; c daily_closes; v_exp numeric; v_diff numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_day > (now() at time zone 'Asia/Dubai')::date then raise exception 'A future day cannot be closed'; end if;
  if exists (select 1 from daily_closes where day = p_day) then raise exception 'This day is already closed'; end if;
  s := public.day_summary(p_day);
  if jsonb_array_length(s->'unresolved') > 0 then raise exception 'Resolve the % open item(s) first', jsonb_array_length(s->'unresolved'); end if;
  if p_counted is null or p_counted < 0 then raise exception 'Enter the cash counted in the drawer'; end if;
  v_exp := coalesce((select sum((x->>'amount')::numeric) from jsonb_array_elements(s->'payments') x where x->>'method' = 'Cash'), 0)
         - coalesce((select sum((x->>'amount')::numeric) from jsonb_array_elements(s->'refunds') x where x->>'method' = 'Cash'), 0);
  v_diff := round(p_counted - v_exp, 2);
  if v_diff <> 0 and coalesce(trim(p_cash_reason), '') = '' then raise exception 'The cash is % AED %. Give a reason', case when v_diff < 0 then 'short by' else 'over by' end, abs(v_diff); end if;
  insert into daily_closes (day, snapshot, note, cash_expected, cash_counted, cash_diff, cash_reason)
  values (p_day, s - 'closed', nullif(trim(p_note), ''), v_exp, p_counted, v_diff, nullif(trim(p_cash_reason), '')) returning * into c;
  perform public._audit('close', 'closed day', jsonb_build_object('item', p_day, 'cash_expected', v_exp, 'cash_counted', p_counted, 'difference', v_diff, 'reason', nullif(trim(p_cash_reason), '')));
  return c;
end $$;

drop function if exists public.reopen_day(date);
create or replace function public.reopen_day(p_day date, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a closed day' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for reopening the day'; end if;
  delete from daily_closes where day = p_day;
  if not found then raise exception 'That day is not closed'; end if;
  perform public._audit('close', 'reopened day', jsonb_build_object('item', p_day, 'reason', trim(p_reason)));
end $$;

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
  perform public._audit('jobs', 'reopened job card', jsonb_build_object('item', b.ref, 'reason', trim(p_reason)));
  return b;
end $$;
grant execute on function public.close_day(date, text, numeric, text), public.reopen_day(date, text), public.reopen_booking(uuid, text) to authenticated;
