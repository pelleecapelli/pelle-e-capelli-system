-- =====================================================================
-- Pelle E Capelli — booking, job card and commission system
-- Supabase schema (Stage A: foundation and booking)
-- Run once on an EMPTY project: Supabase dashboard → SQL Editor → New query → Run
-- =====================================================================

create extension if not exists btree_gist;

-- ---------------------------------------------------------------------
-- Settings (one row) and reference tables
-- ---------------------------------------------------------------------
create table if not exists public.settings (
  id                 int primary key default 1 check (id = 1),
  salon_name         text    not null default 'Pelle E Capelli',
  trn                text,
  open_time          time    not null default '10:00',
  close_time         time    not null default '19:00',
  slot_minutes       int     not null default 30 check (slot_minutes in (10,15,20,30,60)),
  buffer_minutes     int     not null default 10 check (buffer_minutes >= 0),
  vat_rate           numeric(5,4) not null default 0.05,
  closed_weekdays    int[]   not null default '{}',            -- 0 = Sunday … 6 = Saturday
  discount_cap       numeric(5,4) not null default 0.10,       -- max discount, share of subtotal
  late_change_hours  int     not null default 2,               -- changes closer than this to the start are flagged
  backup_weekday     int     not null default 0 check (backup_weekday between 0 and 6),  -- weekly backup prompt (0 = Sunday)
  extras_need_confirmation boolean not null default true  -- technician-reported extras wait for reception (true) or count at once (false)
);
insert into public.settings (id) values (1) on conflict do nothing;

-- Home-service areas: travel time (each way) blocks the technician's calendar
create table if not exists public.areas (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,
  travel_mins int  not null default 30 check (travel_mins >= 0),
  active      boolean not null default true
);

create table if not exists public.technicians (
  id             uuid primary key default gen_random_uuid(),
  name           text not null unique,
  specialization text,
  working_days   int[] not null default '{0,1,2,3,4,5,6}',      -- 0 = Sunday … 6 = Saturday
  daily_quota    numeric(10,2) not null default 0 check (daily_quota >= 0),
  does_home      boolean not null default false,                -- can be sent on home-service jobs
  active         boolean not null default true
);

-- price_is = internal (salon) service price; price_hs = home service price (NULL = not offered at home)
create table if not exists public.services (
  id            uuid primary key default gen_random_uuid(),
  code          text not null unique,
  name          text not null unique,
  category      text not null default 'General',
  duration_mins int  not null check (duration_mins > 0),
  price_is      numeric(10,2) check (price_is >= 0),
  price_hs      numeric(10,2) check (price_hs >= 0),
  active        boolean not null default true
);

-- Combos: one code and price; the services inside are booked (and paid for) separately
create table if not exists public.combos (
  id       uuid primary key default gen_random_uuid(),
  code     text not null unique,
  name     text not null unique,
  price_is numeric(10,2) check (price_is >= 0),
  price_hs numeric(10,2) check (price_hs >= 0),
  active   boolean not null default true
);
create table if not exists public.combo_items (
  combo_id   uuid not null references public.combos(id)   on delete cascade,
  service_id uuid not null references public.services(id) on delete restrict,
  position   int  not null default 0,
  primary key (combo_id, service_id)
);

-- which technician can perform which service
create table if not exists public.technician_services (
  technician_id uuid not null references public.technicians(id) on delete cascade,
  service_id    uuid not null references public.services(id)    on delete cascade,
  primary key (technician_id, service_id)
);

-- ---------------------------------------------------------------------
-- Staff logins → roles
-- ---------------------------------------------------------------------
create table if not exists public.profiles (
  user_id       uuid primary key references auth.users(id) on delete cascade,
  full_name     text,
  role          text not null check (role in ('reception','technician','manager','owner')),
  technician_id uuid references public.technicians(id),
  working_days  int[] not null default '{0,1,2,3,4,5,6}',
  active        boolean not null default true
);

create or replace function public.current_role_name() returns text
language sql stable security definer set search_path = public as
$$ select role from public.profiles where user_id = auth.uid() and active $$;

create or replace function public.current_tech_id() returns uuid
language sql stable security definer set search_path = public as
$$ select technician_id from public.profiles where user_id = auth.uid() and active $$;

create or replace function public.is_front_desk() returns boolean
language sql stable security definer set search_path = public as
$$ select coalesce(public.current_role_name() in ('reception','manager'), false) $$;

-- Day-by-day roster: a technician or receptionist is off (or extra on) for one date
create table if not exists public.roster_overrides (
  id            uuid primary key default gen_random_uuid(),
  technician_id uuid references public.technicians(id) on delete cascade,
  profile_id    uuid references public.profiles(user_id) on delete cascade,
  work_date     date not null,
  working       boolean not null,
  note          text,
  created_by    uuid default auth.uid(),
  check ((technician_id is not null) <> (profile_id is not null))
);
create unique index if not exists roster_tech_day on public.roster_overrides (technician_id, work_date) where technician_id is not null;
create unique index if not exists roster_prof_day on public.roster_overrides (profile_id, work_date)    where profile_id is not null;

-- Does this technician work on this calendar date (Asia/Dubai)? Override beats the weekly pattern.
create or replace function public.works_on(p_tech uuid, p_date date) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select ro.working from roster_overrides ro where ro.technician_id = p_tech and ro.work_date = p_date),
    (select extract(dow from p_date)::int = any (t.working_days) and t.active from technicians t where t.id = p_tech),
    false)
$$;

-- Same number written differently (050…, +971 50…, 00971 50…) must match one customer
create or replace function public.normalize_phone(p text) returns text
language sql immutable as $$
  select case
    when d like '00971%'                      then '0' || substr(d, 6)
    when d like '971%' and length(d) >= 11    then '0' || substr(d, 4)
    else d end
  from (select regexp_replace(coalesce(p, ''), '\D', '', 'g') as d) x
$$;

-- ---------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------
create table if not exists public.customers (
  id         uuid primary key default gen_random_uuid(),
  first_name text not null,
  last_name  text,
  name       text generated always as (trim(first_name || ' ' || coalesce(last_name, ''))) stored,
  phone      text not null,
  phone_norm text not null unique,
  email      text,
  birthday   date,
  address    text,
  notes      text,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Bookings, service lines, technician time blocks, audit trail
-- ---------------------------------------------------------------------
create sequence if not exists public.booking_seq;

create table if not exists public.bookings (
  id             uuid primary key default gen_random_uuid(),
  ref            text not null unique,
  customer_id    uuid not null references public.customers(id),
  customer_name  text not null,
  location       text not null default 'IS' check (location in ('IS','HS')),   -- internal or home service
  area_id        uuid references public.areas(id),
  travel_mins    int  not null default 0,
  addr_building  text,
  addr_unit      text,
  addr_contact   text,
  start_at       timestamptz not null,
  end_at         timestamptz not null,
  status         text not null default 'Confirmed'
                 check (status in ('Confirmed','Arrived','In Progress','Service Done','Completed','Cancelled','No Show')),
  notes          text,
  vat_rate       numeric(5,4) not null default 0.05,
  -- discount (all discounts need the manager's approval; used from Stage B)
  discount_pct       numeric(5,4) not null default 0,
  discount_amount    numeric(10,2) not null default 0,
  discount_status    text not null default 'none' check (discount_status in ('none','pending','approved','rejected')),
  discount_reason    text,
  discount_by        uuid,
  discount_decided_by uuid,
  -- progress stamps
  arrived_at     timestamptz,
  arrived_by     uuid,
  started_at     timestamptz,
  done_at        timestamptz,
  completed_at   timestamptz,
  external_invoice_no text,
  created_by     uuid default auth.uid(),
  created_at     timestamptz not null default now(),
  check (end_at > start_at),
  check (location = 'IS' or (area_id is not null and addr_building is not null and addr_unit is not null))
);
create index if not exists bookings_start_idx    on public.bookings (start_at);
create index if not exists bookings_customer_idx on public.bookings (customer_id);

-- One line per service rendered. A combo becomes several lines sharing combo_id.
create table if not exists public.booking_lines (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references public.bookings(id) on delete cascade,
  group_no      int  not null default 0,
  combo_id      uuid references public.combos(id),
  combo_code    text,
  service_id    uuid references public.services(id),
  code          text not null,
  name          text not null,
  duration_mins int  not null default 0,
  list_price    numeric(10,2) not null default 0,   -- normal price for this booking type (IS or HS)
  price         numeric(10,2) not null default 0,   -- price charged (combo share included) — commission is based on this
  qty           int  not null default 1 check (qty > 0),
  technician_id uuid not null references public.technicians(id),
  start_at      timestamptz not null,
  end_at        timestamptz not null,
  kind          text not null default 'booked' check (kind in ('booked','additional')),
  reported_by   text,
  status        text not null default 'active' check (status in ('active','cancelled')),
  cancel_reason text,
  cancelled_by  uuid,
  cancelled_at  timestamptz,
  created_at    timestamptz not null default now(),
  check (end_at > start_at)
);
create index if not exists booking_lines_booking_idx on public.booking_lines (booking_id);
create index if not exists booking_lines_tech_idx    on public.booking_lines (technician_id, start_at);

-- What blocks a technician: their lines in this booking plus travel (home) or cleaning buffer (salon).
-- The exclusion constraint makes a double booking impossible, even for two simultaneous submissions.
create table if not exists public.booking_blocks (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references public.bookings(id) on delete cascade,
  technician_id uuid not null references public.technicians(id),
  block_start   timestamptz not null,
  block_end     timestamptz not null,
  active        boolean not null default true,
  check (block_end > block_start)
);
alter table public.booking_blocks drop constraint if exists no_double_booking;
alter table public.booking_blocks add constraint no_double_booking
  exclude using gist (technician_id with =, tstzrange(block_start, block_end) with &&) where (active);
create index if not exists booking_blocks_booking_idx on public.booking_blocks (booking_id);

-- Audit trail (written only by the functions below)
create table if not exists public.booking_events (
  id         uuid primary key default gen_random_uuid(),
  booking_id uuid references public.bookings(id) on delete cascade,
  kind       text not null,
  detail     jsonb not null default '{}',
  actor      uuid default auth.uid(),
  at         timestamptz not null default now()
);
create index if not exists booking_events_booking_idx on public.booking_events (booking_id, at);

-- A cancelled or no-show booking frees the technician's time
create or replace function public.bookings_free_blocks() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status in ('Cancelled','No Show') and old.status not in ('Cancelled','No Show') then
    update booking_blocks set active = false where booking_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists bookings_free_blocks_trg on public.bookings;
create trigger bookings_free_blocks_trg after update of status on public.bookings
  for each row execute function public.bookings_free_blocks();

-- ---------------------------------------------------------------------
-- Customer statistics
-- ---------------------------------------------------------------------
create or replace view public.customer_stats with (security_invoker = true) as
with bt as (
  select b.id, b.customer_id, b.status, b.start_at,
         round(greatest(coalesce(sum(l.price * l.qty) filter (where l.status = 'active'), 0)
                        - case when b.discount_status = 'approved' then b.discount_amount else 0 end, 0)
               * (1 + b.vat_rate), 2) as total,
         coalesce(sum(l.qty) filter (where l.kind = 'booked'), 0)                         as svc_requested,
         coalesce(sum(l.qty) filter (where l.status = 'active'), 0)                       as svc_rendered
  from public.bookings b
  left join public.booking_lines l on l.booking_id = b.id
  group by b.id
),
fav as (
  select distinct on (b.customer_id) b.customer_id, l.technician_id
  from public.booking_lines l join public.bookings b on b.id = l.booking_id
  where b.status = 'Completed' and l.status = 'active'
  group by b.customer_id, l.technician_id
  order by b.customer_id, count(*) desc, l.technician_id
),
late as (
  select b.customer_id, count(*) as late_changes
  from public.booking_events e join public.bookings b on b.id = e.booking_id
  where e.kind = 'late_change' group by b.customer_id
)
select c.id as customer_id,
       count(bt.id) filter (where bt.status not in ('Cancelled','No Show'))        as total_bookings,
       count(bt.id) filter (where bt.status = 'Completed')                         as visits,
       count(bt.id) filter (where bt.status = 'No Show')                           as no_shows,
       count(bt.id) filter (where bt.status = 'Cancelled')                         as cancellations,
       coalesce(max(late.late_changes), 0)                                         as late_changes,
       min(bt.start_at) filter (where bt.status = 'Completed')                     as first_visit,
       max(bt.start_at) filter (where bt.status = 'Completed')                     as last_visit,
       coalesce(sum(bt.total) filter (where bt.status = 'Completed'), 0)           as total_spent,
       coalesce(sum(bt.svc_requested) filter (where bt.status not in ('Cancelled','No Show')), 0) as services_requested,
       coalesce(sum(bt.svc_rendered)  filter (where bt.status = 'Completed'), 0)   as services_rendered,
       max(fav.technician_id::text)::uuid                                          as favourite_technician_id
from public.customers c
left join bt   on bt.customer_id  = c.id
left join fav  on fav.customer_id = c.id
left join late on late.customer_id = c.id
group by c.id;

-- ---------------------------------------------------------------------
-- Building a booking (shared by create and edit)
-- p_items: [
--   {"type":"service","service_id":"…","qty":1,"technician_id":"…"},
--   {"type":"combo","combo_id":"…","timing":"same"|"sequential","technicians":{"<service_id>":"<technician_id>"}}
-- ]
-- Groups run one after the other from p_start. Inside a combo the services run at the same time or in turn.
-- ---------------------------------------------------------------------
create or replace function public._build_booking(
  p_booking uuid, p_start timestamptz, p_location text, p_area uuid, p_items jsonb
) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  v_buffer int; v_travel int := 0; v_hs boolean := (p_location = 'HS');
  v_cursor timestamptz := p_start; v_group int := 0;
  it jsonb; v_svc services; v_cmb combos; r record;
  v_tech uuid; v_qty int; v_dur int; v_end timestamptz; v_gend timestamptz; v_price numeric; v_cp numeric;
  v_sum numeric; v_alloc numeric; v_left numeric; v_i int; v_n int; v_timing text; v_s timestamptz;
  v_date date;
begin
  select buffer_minutes into v_buffer from settings where id = 1;
  if v_hs then
    select travel_mins into v_travel from areas where id = p_area and active;
    if not found then raise exception 'Choose a home-service area'; end if;
  end if;

  for it in select * from jsonb_array_elements(p_items) loop
    v_group := v_group + 1;
    if it->>'type' = 'service' then
      select * into v_svc from services where id = (it->>'service_id')::uuid and active;
      if not found then raise exception 'Service not available'; end if;
      v_price := case when v_hs then v_svc.price_hs else v_svc.price_is end;
      if v_price is null then raise exception '% is not offered for this type of booking (salon or home)', v_svc.name; end if;
      v_qty := greatest(coalesce((it->>'qty')::int, 1), 1);
      v_tech := (it->>'technician_id')::uuid;
      v_dur := v_svc.duration_mins * v_qty;
      v_end := v_cursor + make_interval(mins => v_dur);
      insert into booking_lines (booking_id, group_no, service_id, code, name, duration_mins, list_price, price, qty,
                                 technician_id, start_at, end_at, kind, reported_by)
      values (p_booking, v_group, v_svc.id, v_svc.code, v_svc.name, v_svc.duration_mins, v_price, v_price, v_qty,
              v_tech, v_cursor, v_end, 'booked', 'reception');
      v_cursor := v_end;

    elsif it->>'type' = 'combo' then
      select * into v_cmb from combos where id = (it->>'combo_id')::uuid and active;
      if not found then raise exception 'Combo not available'; end if;
      v_cp := case when v_hs then v_cmb.price_hs else v_cmb.price_is end;
      if v_cp is null then raise exception '% is not offered for this type of booking (salon or home)', v_cmb.name; end if;
      v_timing := coalesce(it->>'timing', 'same');
      select count(*), sum(case when v_hs then s.price_hs else s.price_is end)
        into v_n, v_sum
        from combo_items ci join services s on s.id = ci.service_id where ci.combo_id = v_cmb.id;
      if v_n = 0 then raise exception 'Combo has no services'; end if;
      if v_sum is null then raise exception '% has a service that is not offered for this type of booking', v_cmb.name; end if;
      v_i := 0; v_left := v_cp; v_gend := v_cursor; v_s := v_cursor;
      for r in select s.*, ci.position from combo_items ci join services s on s.id = ci.service_id
                where ci.combo_id = v_cmb.id order by ci.position, s.name loop
        v_i := v_i + 1;
        v_price := case when v_hs then r.price_hs else r.price_is end;
        -- combo price shared in proportion to the normal prices; the last service takes the rounding remainder
        v_alloc := case when v_i = v_n then v_left
                        when v_sum = 0 then round(v_cp / v_n, 2)
                        else round(v_cp * v_price / v_sum, 2) end;
        v_left := v_left - v_alloc;
        v_tech := nullif(it->'technicians'->>(r.id::text), '')::uuid;
        if v_tech is null then raise exception 'Choose a technician for %', r.name; end if;
        if v_timing = 'sequential' then v_s := v_gend; else v_s := v_cursor; end if;
        v_end := v_s + make_interval(mins => r.duration_mins);
        insert into booking_lines (booking_id, group_no, combo_id, combo_code, service_id, code, name, duration_mins,
                                   list_price, price, qty, technician_id, start_at, end_at, kind, reported_by)
        values (p_booking, v_group, v_cmb.id, v_cmb.code, r.id, r.code, r.name, r.duration_mins,
                v_price, v_alloc, 1, v_tech, v_s, v_end, 'booked', 'reception');
        v_gend := greatest(v_gend, v_end);
        if v_timing = 'sequential' then v_gend := v_end; end if;
      end loop;
      v_cursor := v_gend;
    else
      raise exception 'Unknown item';
    end if;
  end loop;

  if v_group = 0 then raise exception 'Select at least one service'; end if;

  -- every technician must be allowed to do their services, be working that day, and not overlap themselves
  v_date := (p_start at time zone 'Asia/Dubai')::date;
  for r in select l.technician_id, l.service_id, l.name, t.name as tname, t.does_home
             from booking_lines l join technicians t on t.id = l.technician_id where l.booking_id = p_booking loop
    if not exists (select 1 from technician_services ts where ts.technician_id = r.technician_id and ts.service_id = r.service_id) then
      raise exception '% is not set up for %', r.tname, r.name;
    end if;
    if not public.works_on(r.technician_id, v_date) then raise exception '% is not working on that day', r.tname; end if;
    if v_hs and not r.does_home then raise exception '% does not do home service', r.tname; end if;
  end loop;
  if exists (select 1 from booking_lines a join booking_lines b
               on a.booking_id = b.booking_id and a.technician_id = b.technician_id and a.id < b.id
              where a.booking_id = p_booking and a.start_at < b.end_at and b.start_at < a.end_at) then
    raise exception 'One technician cannot do two services at the same time';
  end if;

  -- one block per technician: first line start to last line end, plus travel (home) or buffer (salon)
  insert into booking_blocks (booking_id, technician_id, block_start, block_end)
  select p_booking, technician_id,
         min(start_at) - make_interval(mins => case when v_hs then v_travel else 0 end),
         max(end_at)   + make_interval(mins => case when v_hs then v_travel else v_buffer end)
    from booking_lines where booking_id = p_booking group by technician_id;

  return v_cursor;
end $$;

-- ---------------------------------------------------------------------
-- Functions the website calls
-- ---------------------------------------------------------------------

-- Take the call: log the booking, create/update the customer, save the services — one transaction
create or replace function public.create_booking(
  p_first text, p_last text, p_phone text, p_email text, p_notes text,
  p_start timestamptz, p_location text, p_area uuid, p_building text, p_unit text, p_contact text,
  p_items jsonb
) returns public.bookings
language plpgsql security definer set search_path = public as $$
declare v_cust customers; v_b bookings; v_end timestamptz; v_vat numeric; v_travel int := 0; v_id uuid := gen_random_uuid();
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if coalesce(trim(p_first), '') = '' or coalesce(trim(p_phone), '') = '' then
    raise exception 'First name and mobile number are required';
  end if;
  if p_location not in ('IS','HS') then raise exception 'Choose internal or home service'; end if;
  if p_location = 'HS' and (coalesce(trim(p_building),'') = '' or coalesce(trim(p_unit),'') = '' or p_area is null) then
    raise exception 'The address is required for home service';
  end if;
  select vat_rate into v_vat from settings where id = 1;
  if p_location = 'HS' then select travel_mins into v_travel from areas where id = p_area; end if;

  insert into customers (first_name, last_name, phone, phone_norm, email)
  values (trim(p_first), nullif(trim(p_last), ''), trim(p_phone), public.normalize_phone(p_phone), nullif(trim(p_email), ''))
  on conflict (phone_norm) do update set email = coalesce(customers.email, excluded.email)
  returning * into v_cust;

  insert into bookings (id, ref, customer_id, customer_name, location, area_id, travel_mins, addr_building, addr_unit, addr_contact,
                        start_at, end_at, notes, vat_rate, created_by)
  values (v_id, 'PC-' || to_char(now() at time zone 'Asia/Dubai', 'YYMMDD') || '-' || lpad(nextval('booking_seq')::text, 4, '0'),
          v_cust.id, v_cust.name, p_location, case when p_location = 'HS' then p_area end, v_travel,
          nullif(trim(p_building),''), nullif(trim(p_unit),''), coalesce(nullif(trim(p_contact),''), v_cust.phone),
          p_start, p_start + interval '1 minute', nullif(trim(p_notes), ''), v_vat, auth.uid());

  v_end := public._build_booking(v_id, p_start, p_location, p_area, p_items);
  update bookings set end_at = v_end where id = v_id returning * into v_b;
  insert into booking_events (booking_id, kind, detail) values (v_id, 'created', jsonb_build_object('start', p_start, 'location', p_location));
  return v_b;
end $$;

-- Change time, services, technicians or location while the booking is still Confirmed
create or replace function public.edit_booking(
  p_id uuid, p_start timestamptz, p_location text, p_area uuid, p_building text, p_unit text, p_contact text,
  p_notes text, p_items jsonb
) returns public.bookings
language plpgsql security definer set search_path = public as $$
declare v_b bookings; v_new bookings; v_end timestamptz; v_travel int := 0; v_late int; v_close boolean;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into v_b from bookings where id = p_id for update;
  if not found then raise exception 'Booking not found'; end if;
  if v_b.status <> 'Confirmed' then raise exception 'Only a Confirmed booking can be changed. Use the job card after the customer has arrived.'; end if;
  if p_location not in ('IS','HS') then raise exception 'Choose internal or home service'; end if;
  if p_location = 'HS' and (coalesce(trim(p_building),'') = '' or coalesce(trim(p_unit),'') = '' or p_area is null) then
    raise exception 'The address is required for home service';
  end if;
  if p_location = 'HS' then select travel_mins into v_travel from areas where id = p_area; end if;

  delete from booking_blocks where booking_id = p_id;
  delete from booking_lines  where booking_id = p_id;
  v_end := public._build_booking(p_id, p_start, p_location, p_area, p_items);
  update bookings set start_at = p_start, end_at = v_end, location = p_location,
         area_id = case when p_location = 'HS' then p_area end, travel_mins = v_travel,
         addr_building = case when p_location = 'HS' then nullif(trim(p_building),'') end,
         addr_unit     = case when p_location = 'HS' then nullif(trim(p_unit),'') end,
         addr_contact  = case when p_location = 'HS' then nullif(trim(p_contact),'') end,
         notes = nullif(trim(p_notes), '')
   where id = p_id returning * into v_new;

  select late_change_hours into v_late from settings where id = 1;
  v_close := now() > v_b.start_at - make_interval(hours => v_late);
  insert into booking_events (booking_id, kind, detail)
  values (p_id, 'edited', jsonb_build_object('old_start', v_b.start_at, 'new_start', p_start, 'late', v_close));
  if v_close then
    insert into booking_events (booking_id, kind, detail) values (p_id, 'late_change', jsonb_build_object('action', 'edited'));
  end if;
  return v_new;
end $$;

-- Status changes. Reception: Arrived (salon bookings), undo Arrived, Cancelled, No Show.
-- Technician (own bookings): start and finish. "Completed" comes with the payment step (Stage B).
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

-- Replace the list of services a technician can perform
create or replace function public.set_technician_services(p_tech uuid, p_services uuid[])
returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Not allowed' using errcode = '42501'; end if;
  delete from technician_services where technician_id = p_tech;
  insert into technician_services (technician_id, service_id) select p_tech, unnest(p_services);
end $$;

revoke execute on function public._build_booking(uuid,timestamptz,text,uuid,jsonb) from public, anon, authenticated;
revoke execute on function public.create_booking(text,text,text,text,text,timestamptz,text,uuid,text,text,text,jsonb) from public, anon;
revoke execute on function public.edit_booking(uuid,timestamptz,text,uuid,text,text,text,text,jsonb)                  from public, anon;
revoke execute on function public.set_booking_status(uuid,text,text)                                                   from public, anon;
revoke execute on function public.set_technician_services(uuid,uuid[])                                                 from public, anon;
grant  execute on function public.create_booking(text,text,text,text,text,timestamptz,text,uuid,text,text,text,jsonb) to authenticated;
grant  execute on function public.edit_booking(uuid,timestamptz,text,uuid,text,text,text,text,jsonb)                  to authenticated;
grant  execute on function public.set_booking_status(uuid,text,text)                                                   to authenticated;
grant  execute on function public.set_technician_services(uuid,uuid[])                                                 to authenticated;

-- ---------------------------------------------------------------------
-- Row-level security: nobody gets in without an active staff role
-- ---------------------------------------------------------------------
revoke all on all tables in schema public from anon;
-- newer Supabase projects do not grant these automatically; row-level security below decides who sees what
-- the server-side role (used only by the staff-admin Edge Function) needs access too
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;
grant usage on schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- config tables: every staff member reads, only the manager edits
do $$
declare t text;
begin
  foreach t in array array['settings','areas','technicians','services','combos','combo_items','technician_services'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "staff read" on public.%I', t);
    execute format('drop policy if exists "manager write" on public.%I', t);
    execute format('create policy "staff read" on public.%I for select to authenticated using (public.current_role_name() is not null)', t);
    execute format('create policy "manager write" on public.%I for all to authenticated using (public.current_role_name() = ''manager'') with check (public.current_role_name() = ''manager'')', t);
  end loop;
end $$;

alter table public.profiles enable row level security;
drop policy if exists "read own profile"  on public.profiles;
drop policy if exists "manager profiles"  on public.profiles;
drop policy if exists "front desk profiles read" on public.profiles;
create policy "read own profile" on public.profiles for select to authenticated using (user_id = auth.uid());
create policy "front desk profiles read" on public.profiles for select to authenticated
  using (public.current_role_name() in ('reception','manager','owner'));
create policy "manager profiles" on public.profiles for all to authenticated
  using (public.current_role_name() = 'manager') with check (public.current_role_name() = 'manager');

alter table public.roster_overrides enable row level security;
drop policy if exists "roster read"  on public.roster_overrides;
drop policy if exists "roster write" on public.roster_overrides;
create policy "roster read"  on public.roster_overrides for select to authenticated using (public.current_role_name() is not null);
create policy "roster write" on public.roster_overrides for all to authenticated
  using (public.current_role_name() in ('reception','manager')) with check (public.current_role_name() in ('reception','manager'));

-- customers: front desk reads/writes (owner reads), only manager deletes
alter table public.customers enable row level security;
drop policy if exists "front desk read"   on public.customers;
drop policy if exists "front desk insert" on public.customers;
drop policy if exists "front desk update" on public.customers;
drop policy if exists "manager delete"    on public.customers;
create policy "front desk read"   on public.customers for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "front desk insert" on public.customers for insert to authenticated with check (public.is_front_desk());
create policy "front desk update" on public.customers for update to authenticated using (public.is_front_desk()) with check (public.is_front_desk());
create policy "manager delete"    on public.customers for delete to authenticated using (public.current_role_name() = 'manager');

-- bookings: front desk and owner see all; a technician sees only bookings they have a service in.
-- Changes go through the functions above (no direct insert/update/delete from the website).
alter table public.bookings enable row level security;
drop policy if exists "front desk read" on public.bookings;
drop policy if exists "technician own"  on public.bookings;
create policy "front desk read" on public.bookings for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "technician own"  on public.bookings for select to authenticated
  using (public.current_role_name() = 'technician' and exists (
    select 1 from public.booking_lines l where l.booking_id = bookings.id and l.technician_id = public.current_tech_id()));

alter table public.booking_lines enable row level security;
drop policy if exists "front desk read" on public.booking_lines;
drop policy if exists "technician own"  on public.booking_lines;
create policy "front desk read" on public.booking_lines for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "technician own"  on public.booking_lines for select to authenticated
  using (public.current_role_name() = 'technician' and technician_id = public.current_tech_id());

alter table public.booking_blocks enable row level security;
drop policy if exists "front desk read" on public.booking_blocks;
create policy "front desk read" on public.booking_blocks for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));

alter table public.booking_events enable row level security;
drop policy if exists "front desk read" on public.booking_events;
create policy "front desk read" on public.booking_events for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));

-- live updates (calendar refreshes when someone else books)
do $$ begin alter publication supabase_realtime add table public.bookings;       exception when others then null; end $$;
do $$ begin alter publication supabase_realtime add table public.booking_lines;  exception when others then null; end $$;
do $$ begin alter publication supabase_realtime add table public.booking_blocks; exception when others then null; end $$;

-- ---------------------------------------------------------------------
-- SAMPLE DATA — replace with your real services, prices and staff
-- (all of this can be edited later; nothing here is real)
-- ---------------------------------------------------------------------
insert into public.areas (name, travel_mins) values
  ('Al Reem Island', 20), ('Khalifa City', 25), ('Yas Island', 30)
on conflict (name) do nothing;

insert into public.technicians (name, specialization, working_days, daily_quota, does_home) values
  ('Maya', 'Nails, hair styling', '{0,1,2,3,4,5,6}', 500, true),
  ('Rosa', 'Nails, hair colour',  '{0,1,2,3,4,5,6}', 450, true),
  ('Lina', 'Hair colour, styling','{1,2,3,4,5,6}',    300, false),
  ('Dana', 'Nails, waxing',       '{0,1,2,3,4,5,6}', 400, true),
  ('Joy',  'Nails, facials',      '{0,1,2,3,5,6}',   400, false)
on conflict (name) do nothing;

insert into public.services (code, name, category, duration_mins, price_is, price_hs) values
  ('HR-010', 'Haircut',            'Hair',  45,  80, 110),
  ('HR-012', 'Blow dry',           'Hair',  45,  80, 110),
  ('HR-020', 'Hair colour',        'Hair', 120, 600, null),
  ('HR-030', 'Hair treatment',     'Hair',  60, 150, 190),
  ('NL-001', 'Manicure',           'Nails', 45, 100, 130),
  ('NL-002', 'Pedicure',           'Nails', 60, 150, 195),
  ('NL-003', 'Gel manicure',       'Nails', 60, 120, 150),
  ('NL-008', 'Gel polish add-on',  'Nails', 20,  40, null),
  ('WX-001', 'Eyebrow threading',  'Waxing',15,  30,  45),
  ('WX-010', 'Full leg wax',       'Waxing',45, 110, 140),
  ('SK-001', 'Facial',             'Skin',  60, 220, null)
on conflict (code) do nothing;

insert into public.combos (code, name, price_is, price_hs) values
  ('CMB-001', 'Mani + Pedi combo', 225, 300)
on conflict (code) do nothing;
insert into public.combo_items (combo_id, service_id, position)
select c.id, s.id, case s.code when 'NL-001' then 1 else 2 end
  from public.combos c join public.services s on s.code in ('NL-001','NL-002') where c.code = 'CMB-001'
on conflict do nothing;

insert into public.technician_services (technician_id, service_id)
select t.id, s.id
from (values
  ('Maya', array['HR-010','HR-012','NL-001','NL-002','NL-003','NL-008']),
  ('Rosa', array['HR-012','HR-020','HR-030','NL-001','NL-002','NL-003','NL-008']),
  ('Lina', array['HR-010','HR-012','HR-020','HR-030']),
  ('Dana', array['NL-001','NL-002','NL-003','NL-008','WX-001','WX-010']),
  ('Joy',  array['NL-001','NL-002','NL-003','NL-008','SK-001'])
) as m(tech, codes)
join public.technicians t on t.name = m.tech
join public.services s on s.code = any (m.codes)
on conflict do nothing;

-- ---------------------------------------------------------------------
-- AFTER you create staff users (Authentication → Users → Add user), give each a role.
-- Copy the user's UUID from the Users list:
--
--   insert into public.profiles (user_id, full_name, role) values ('<uuid>', 'Manager name', 'manager');
--   insert into public.profiles (user_id, full_name, role) values ('<uuid>', 'Owner name', 'owner');
--   insert into public.profiles (user_id, full_name, role) values ('<uuid>', 'Reception name', 'reception');
--   insert into public.profiles (user_id, full_name, role, technician_id)
--   values ('<uuid>', 'Maya', 'technician', (select id from public.technicians where name = 'Maya'));
-- ---------------------------------------------------------------------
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
-- Patch 5: a read-only summary of a job card for the technician working on it
-- (all services with prices and the total, so they can explain the cost to the customer).
-- Only for bookings the technician has a service in. No commission, payments or other staff details.
create or replace function public.technician_job_summary(p_booking uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_tech uuid := public.current_tech_id(); v_b bookings; v_t record;
begin
  if v_role is null then return null; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = v_tech) then return null; end if;
  select * into v_b from bookings where id = p_booking;
  if not found then return null; end if;
  select * into v_t from booking_totals(p_booking);
  return jsonb_build_object(
    'booking', jsonb_build_object('id', v_b.id, 'ref', v_b.ref, 'customer_name', v_b.customer_name, 'location', v_b.location, 'status', v_b.status,
      'start_at', v_b.start_at, 'end_at', v_b.end_at, 'addr_building', v_b.addr_building, 'addr_unit', v_b.addr_unit, 'addr_contact', v_b.addr_contact,
      'vat_rate', v_b.vat_rate, 'discount_status', v_b.discount_status, 'notes', v_b.notes),
    'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'code', l.code, 'qty', l.qty, 'price', l.price, 'list_price', l.list_price,
        'price_type', l.price_type, 'price_confirmed', l.price_confirmed, 'confirmed', l.confirmed, 'kind', l.kind, 'reported_by', l.reported_by, 'combo_code', l.combo_code,
        'technician', t.name, 'mine', l.technician_id = v_tech, 'start_at', l.start_at, 'end_at', l.end_at) order by l.start_at, l.name)
        from booking_lines l join technicians t on t.id = l.technician_id where l.booking_id = p_booking and l.status = 'active'), '[]'::jsonb),
    'totals', jsonb_build_object('subtotal', v_t.subtotal, 'discount', v_t.discount, 'vat', v_t.vat, 'total', v_t.total));
end $$;
revoke all on function public.technician_job_summary(uuid) from public;
grant execute on function public.technician_job_summary(uuid) to authenticated;
-- Patch 6: notes from technicians to reception, attached to a booking.
create table if not exists public.booking_notes (
  id          uuid primary key default gen_random_uuid(),
  booking_id  uuid not null references public.bookings(id) on delete cascade,
  author      uuid default auth.uid(),
  author_name text not null,
  author_role text not null,
  body        text not null check (length(trim(body)) > 0 and length(body) <= 1000),
  created_at  timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid
);
create index if not exists booking_notes_booking_idx on public.booking_notes (booking_id, created_at);
create index if not exists booking_notes_open_idx on public.booking_notes (booking_id) where resolved_at is null;

alter table public.booking_notes enable row level security;
drop policy if exists "front desk read notes" on public.booking_notes;
create policy "front desk read notes" on public.booking_notes for select to authenticated
  using (public.current_role_name() in ('reception','manager','owner'));
grant select on public.booking_notes to authenticated;
grant all on public.booking_notes to service_role;

-- A technician (on a booking they work on) or the front desk writes a note
create or replace function public.add_booking_note(p_booking uuid, p_body text) returns void
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); v_name text;
begin
  if v_role is null then raise exception 'Not allowed'; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then
    raise exception 'You can only add notes to your own jobs'; end if;
  if v_role = 'owner' then raise exception 'Not allowed'; end if;
  if coalesce(trim(p_body), '') = '' then raise exception 'Write the note first'; end if;
  select coalesce(nullif(full_name, ''), 'Staff') into v_name from profiles where user_id = auth.uid();
  insert into booking_notes (booking_id, author_name, author_role, body) values (p_booking, v_name, v_role, trim(p_body));
end $$;

-- Notes of one booking (technicians only for bookings they work on)
create or replace function public.booking_notes_for(p_booking uuid) returns setof public.booking_notes
language plpgsql stable security definer set search_path = public as $$
declare v_role text := public.current_role_name();
begin
  if v_role is null then return; end if;
  if v_role = 'technician' and not exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then return; end if;
  return query select * from booking_notes where booking_id = p_booking order by created_at;
end $$;

-- Reception marks a note as seen
create or replace function public.resolve_booking_note(p_note uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_front_desk() then raise exception 'Only reception or the manager can do this'; end if;
  update booking_notes set resolved_at = now(), resolved_by = auth.uid() where id = p_note and resolved_at is null;
end $$;

revoke all on function public.add_booking_note(uuid, text), public.booking_notes_for(uuid), public.resolve_booking_note(uuid) from public;
grant execute on function public.add_booking_note(uuid, text), public.booking_notes_for(uuid), public.resolve_booking_note(uuid) to authenticated;
