-- Patch 36: technicians are told what happened to their own work.
--   their extra confirmed or rejected (with the reason), a service cancelled,
--   their proposed price accepted or changed, a service moved to or away from them, a service split with them.
-- Needs Patch 35. Safe to run twice.

create or replace function public._notify_tech(p_tech uuid, p_tag text, p_title text, p_body text, p_booking uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if p_tech is null then return; end if;
  insert into notifications (user_id, tag, title, body, link, booking_id)
  select p.user_id, p_tag, p_title, p_body, '#/jobcards/' || p_booking, p_booking
    from profiles p where p.active and p.role = 'technician' and p.technician_id = p_tech and p.user_id is distinct from auth.uid();
end $$;

create or replace function public._tr_tech_line() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; t text; m text;
begin
  select * into b from bookings where id = new.booking_id;
  m := ' · ' || b.ref || ' · ' || b.customer_name;
  -- extra confirmed
  if new.kind = 'additional' and new.reported_by = 'technician' and new.confirmed and not old.confirmed and new.status = 'active' then
    perform _notify_tech(new.technician_id, 'extra', 'Your extra was confirmed', new.name || m, new.booking_id);
  end if;
  -- extra rejected / service cancelled
  if old.status = 'active' and new.status = 'cancelled' then
    if new.kind = 'additional' and new.reported_by = 'technician' and not old.confirmed then
      perform _notify_tech(new.technician_id, 'extra', 'Your extra was rejected', new.name || coalesce(' · "' || new.cancel_reason || '"', '') || m, new.booking_id);
    else
      perform _notify_tech(new.technician_id, 'extra', 'A service was cancelled', new.name || coalesce(' · "' || new.cancel_reason || '"', '') || m, new.booking_id);
    end if;
  end if;
  -- proposed price answered
  if old.proposed_price is not null and new.price_confirmed and not old.price_confirmed and new.status = 'active' then
    if new.price = old.proposed_price then
      perform _notify_tech(new.technician_id, 'price', 'Your price was accepted', new.name || ' AED ' || to_char(new.price, 'FM999990.00') || m, new.booking_id);
    else
      perform _notify_tech(new.technician_id, 'price', 'Your price was changed', new.name || ': you proposed AED ' || to_char(old.proposed_price, 'FM999990.00') ||
        ', set to AED ' || to_char(new.price, 'FM999990.00') || m, new.booking_id);
    end if;
  end if;
  -- moved between technicians
  if new.technician_id is distinct from old.technician_id and new.status = 'active' then
    perform _notify_tech(new.technician_id, 'assign', 'A service was assigned to you', new.name || ' · ' || to_char(new.start_at at time zone 'Asia/Dubai', 'HH24:MI') || m, new.booking_id);
    perform _notify_tech(old.technician_id, 'assign', 'A service was moved away from you', new.name || m, new.booking_id);
  end if;
  return new;
end $$;
drop trigger if exists notify_tech_line on public.booking_lines;
create trigger notify_tech_line after update on public.booking_lines for each row execute function public._tr_tech_line();

create or replace function public._tr_tech_split() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; a uuid; z uuid;
begin
  select * into b from bookings where id = new.booking_id;
  select id into a from technicians where name = new.detail->>'from' limit 1;
  select id into z from technicians where name = new.detail->>'with' limit 1;
  perform _notify_tech(a, 'assign', 'A service was split', (new.detail->>'service') || ' shared with ' || (new.detail->>'with') || ' · ' || b.ref || ' · ' || b.customer_name, b.id);
  perform _notify_tech(z, 'assign', 'A service was split with you', (new.detail->>'service') || ' shared with ' || (new.detail->>'from') || ' · ' || b.ref || ' · ' || b.customer_name, b.id);
  return new;
end $$;
drop trigger if exists notify_tech_split on public.booking_events;
create trigger notify_tech_split after insert on public.booking_events for each row when (new.kind = 'line_split') execute function public._tr_tech_split();

revoke execute on function public._notify_tech(uuid, text, text, text, uuid), public._tr_tech_line(), public._tr_tech_split() from public, anon, authenticated;
insert into public.patch_log (patch, name) values (36, 'Technician notifications') on conflict (patch) do nothing;
notify pgrst, 'reload schema';
