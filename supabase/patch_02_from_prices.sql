-- Patch 2: "From" (starting-price) services. Run once in Supabase → SQL Editor. Safe to run again.

alter table public.services      add column if not exists price_type text not null default 'fixed' check (price_type in ('fixed','from'));
alter table public.booking_lines add column if not exists price_type text not null default 'fixed' check (price_type in ('fixed','from'));
alter table public.booking_lines add column if not exists price_confirmed boolean not null default true;
alter table public.booking_lines add column if not exists price_reason text;
alter table public.booking_lines add column if not exists price_changed_by uuid;
alter table public.booking_lines add column if not exists price_changed_at timestamptz;
alter table public.settings      add column if not exists price_reasons text[] not null default
  '{Longer or thicker hair,Extra product used,Special request,Added treatment,Other}';

-- Sample: Facial and Hair colour start from their listed price
update public.services set price_type = 'from' where code in ('SK-001','HR-020');

-- Every new standalone line of a "from" service starts at the base price, waiting for the final price
create or replace function public._line_price_type() returns trigger
language plpgsql security definer set search_path = public as $$
declare t text;
begin
  if new.service_id is not null and new.combo_id is null then
    select price_type into t from services where id = new.service_id;
    if t = 'from' then new.price_type := 'from'; new.price_confirmed := false; end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_line_price_type on public.booking_lines;
create trigger trg_line_price_type before insert on public.booking_lines for each row execute function public._line_price_type();

-- Reception / manager set the final price of a "from" line (never below the base price)
create or replace function public.set_line_price(p_line uuid, p_price numeric, p_reason text default null)
returns public.booking_lines
language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings; v_old numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  if not found then raise exception 'Service not found'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['Confirmed','Arrived','In Progress','Service Done']);
  if l.status <> 'active' then raise exception 'This service is cancelled'; end if;
  if l.price_type <> 'from' or l.combo_id is not null then raise exception 'This service has a fixed price'; end if;
  if p_price is null or p_price < l.list_price then
    raise exception 'The final price cannot be below the starting price (%)', to_char(l.list_price, 'FM999990.00');
  end if;
  p_price := round(p_price, 2);
  if p_price <> l.list_price and coalesce(trim(p_reason), '') = '' then raise exception 'Choose a reason for the price change'; end if;
  v_old := l.price;
  update booking_lines set price = p_price, price_confirmed = true, price_reason = nullif(trim(p_reason), ''),
         price_changed_by = auth.uid(), price_changed_at = now()
   where id = p_line returning * into l;
  perform public._discount_recheck(l.booking_id);
  perform public._event(l.booking_id, 'price_set', jsonb_build_object('service', l.name, 'from', v_old, 'to', p_price, 'base', l.list_price, 'reason', p_reason));
  return l;
end $$;
grant execute on function public.set_line_price(uuid, numeric, text) to authenticated;

-- A job card cannot be completed while a "from" price is not confirmed
create or replace function public._block_unconfirmed_prices() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'Completed' and old.status <> 'Completed'
     and exists (select 1 from booking_lines where booking_id = new.id and status = 'active' and not price_confirmed) then
    raise exception 'Confirm the final price of the services marked "from" first';
  end if;
  return new;
end $$;
drop trigger if exists trg_block_unconfirmed_prices on public.bookings;
create trigger trg_block_unconfirmed_prices before update on public.bookings for each row execute function public._block_unconfirmed_prices();
