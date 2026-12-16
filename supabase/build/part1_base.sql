-- PART 1 of 3: base database (schema, stage B, stage C). Paste into Supabase SQL Editor and Run.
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
-- =====================================================================
-- Pelle E Capelli — Stage B: job card (extras, line cancellation, discounts,
-- split payments, tips, completion lock, refunds)
-- Run ONCE after schema.sql: Supabase → SQL Editor → New query → paste → Run.
-- Safe to run again (it only adds things that are missing).
-- =====================================================================

alter table public.settings
  add column if not exists discount_reasons text[] not null default
    array['Loyal customer','Service recovery','Friends & family','Promotion','Other'];
alter table public.settings add column if not exists extras_need_confirmation boolean not null default true;

alter table public.booking_lines add column if not exists confirmed boolean not null default true;  -- false = reported by a technician, waiting for reception

alter table public.bookings
  add column if not exists discount_requested_at timestamptz,
  add column if not exists discount_decided_at   timestamptz,
  add column if not exists discount_note         text,
  add column if not exists refunded_amount       numeric(10,2) not null default 0;

-- ---------------------------------------------------------------------
-- Payments, tips, refunds
-- ---------------------------------------------------------------------
create table if not exists public.booking_payments (
  id         uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  method     text not null check (method in ('Cash','Card','Bank transfer','Other')),
  amount     numeric(10,2) not null check (amount > 0),
  reference  text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists booking_payments_booking_idx on public.booking_payments (booking_id);

-- Tips are separate from sales (no VAT, no quota, no commission). Cash tips handed over directly are not recorded.
create table if not exists public.booking_tips (
  id            uuid primary key default gen_random_uuid(),
  booking_id    uuid not null references public.bookings(id) on delete cascade,
  technician_id uuid not null references public.technicians(id),
  method        text not null check (method in ('Card','Bank transfer','Other')),
  amount        numeric(10,2) not null check (amount > 0),
  status        text not null default 'owed' check (status in ('owed','paid')),
  paid_at       timestamptz,
  paid_by       uuid,
  created_at    timestamptz not null default now()
);
create index if not exists booking_tips_booking_idx on public.booking_tips (booking_id);
create index if not exists booking_tips_tech_idx    on public.booking_tips (technician_id, status);

create table if not exists public.booking_refunds (
  id           uuid primary key default gen_random_uuid(),
  booking_id   uuid not null references public.bookings(id) on delete cascade,
  amount       numeric(10,2) not null check (amount > 0),
  method       text not null check (method in ('Cash','Card','Bank transfer','Other')),
  reason       text not null,
  reverse_tip  boolean not null default false,
  status       text not null default 'requested' check (status in ('requested','approved','rejected')),
  requested_by uuid default auth.uid(),
  requested_at timestamptz not null default now(),
  decided_by   uuid,
  decided_at   timestamptz,
  decision_note text
);
create index if not exists booking_refunds_booking_idx on public.booking_refunds (booking_id);

-- ---------------------------------------------------------------------
-- Totals: one place that defines the money (the website mirrors it)
-- subtotal = active, confirmed lines · discount only when approved · VAT on the net · total
-- ---------------------------------------------------------------------
create or replace function public.booking_totals(p_id uuid)
returns table (subtotal numeric, discount numeric, vat numeric, total numeric)
language sql stable security definer set search_path = public as $$
  select s.sub, d.disc, round((s.sub - d.disc) * b.vat_rate, 2),
         round(s.sub - d.disc, 2) + round((s.sub - d.disc) * b.vat_rate, 2)
    from bookings b
   cross join lateral (select coalesce(sum(l.price * l.qty), 0)::numeric as sub
                         from booking_lines l where l.booking_id = b.id and l.status = 'active' and l.confirmed) s
   cross join lateral (select case when b.discount_status = 'approved' then least(b.discount_amount, s.sub) else 0 end as disc) d
   where b.id = p_id
$$;

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------
create or replace function public._event(p_booking uuid, p_kind text, p_detail jsonb default '{}')
returns void language sql security definer set search_path = public as
$$ insert into booking_events (booking_id, kind, detail) values (p_booking, p_kind, p_detail) $$;

-- Any change to what is being sold sends an approved discount back for approval
create or replace function public._discount_recheck(p_booking uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update bookings set discount_status = 'pending', discount_amount = 0, discount_decided_by = null, discount_decided_at = null
   where id = p_booking and discount_status = 'approved';
  if found then perform public._event(p_booking, 'discount_reapproval', '{}'); end if;
end $$;

create or replace function public._lock_check(b public.bookings, allowed text[])
returns void language plpgsql as $$
begin
  if b.status = 'Completed' then raise exception 'This job card is completed and locked. Ask a manager to reopen it.'; end if;
  if not (b.status = any (allowed)) then raise exception 'Not possible while the booking is %', b.status; end if;
end $$;

-- ---------------------------------------------------------------------
-- Extra services
-- ---------------------------------------------------------------------
create or replace function public.add_line(p_booking uuid, p_service uuid, p_qty int default 1, p_tech uuid default null)
returns public.booking_lines
language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); b bookings; s services; v_tech uuid; v_price numeric; v_line booking_lines; v_front boolean; v_conf boolean;
begin
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  v_front := v_role in ('reception','manager');
  if v_front then
    perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
    v_tech := p_tech;
  elsif v_role = 'technician' and exists (select 1 from booking_lines l where l.booking_id = p_booking and l.technician_id = public.current_tech_id()) then
    perform public._lock_check(b, array['In Progress']);
    v_tech := public.current_tech_id();
  else raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_tech is null then raise exception 'Choose the technician who did the service'; end if;
  -- an extra counts at once when reception added it, or when the salon setting says technicians' extras need no confirmation
  v_conf := v_front or not coalesce((select extras_need_confirmation from settings where id = 1), true);
  select * into s from services where id = p_service and active;
  if not found then raise exception 'Service not available'; end if;
  v_price := case when b.location = 'HS' then s.price_hs else s.price_is end;
  if v_price is null then raise exception '% is not offered for this type of booking (salon or home)', s.name; end if;
  if not exists (select 1 from technician_services ts where ts.technician_id = v_tech and ts.service_id = s.id) then
    raise exception 'That technician is not set up for %', s.name;
  end if;
  p_qty := greatest(coalesce(p_qty, 1), 1);
  insert into booking_lines (booking_id, group_no, service_id, code, name, duration_mins, list_price, price, qty,
                             technician_id, start_at, end_at, kind, reported_by, confirmed)
  values (p_booking, coalesce((select max(group_no) from booking_lines where booking_id = p_booking), 0) + 1, s.id, s.code, s.name,
          s.duration_mins, v_price, v_price, p_qty, v_tech, b.end_at, b.end_at + make_interval(mins => s.duration_mins * p_qty),
          'additional', case when v_front then 'reception' else 'technician' end, v_conf)
  returning * into v_line;
  if v_conf then perform public._discount_recheck(p_booking); end if;
  perform public._event(p_booking, 'line_added', jsonb_build_object('service', s.name, 'qty', p_qty, 'confirmed', v_conf));
  return v_line;
end $$;

-- Reception confirms (or rejects) an extra a technician reported
create or replace function public.confirm_line(p_line uuid, p_accept boolean default true)
returns void language plpgsql security definer set search_path = public as $$
declare l booking_lines; b bookings;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into l from booking_lines where id = p_line;
  -- reject also works on a technician's extra that counted at once (setting: no confirmation needed)
  if not found or l.kind <> 'additional' or (l.confirmed and (p_accept or l.reported_by is distinct from 'technician')) then raise exception 'Nothing to confirm'; end if;
  select * into b from bookings where id = l.booking_id for update;
  perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
  if p_accept then
    update booking_lines set confirmed = true where id = p_line;
    perform public._discount_recheck(l.booking_id);
    perform public._event(l.booking_id, 'line_confirmed', jsonb_build_object('service', l.name));
  else
    delete from booking_lines where id = p_line;
    if l.confirmed then perform public._discount_recheck(l.booking_id); end if;
    perform public._event(l.booking_id, 'line_rejected', jsonb_build_object('service', l.name));
  end if;
end $$;

-- ---------------------------------------------------------------------
-- Cancel a service on the job card (reason required).
-- Before the service starts reception can do it; after that only a manager.
-- A combo part: the other part(s) go back to their regular code and normal price. p_whole cancels the whole combo.
-- ---------------------------------------------------------------------
create or replace function public.cancel_line(p_line uuid, p_reason text, p_whole boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare v_role text := public.current_role_name(); l booking_lines; b bookings; v_ids uuid[]; v_techs uuid[]; t uuid;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for cancelling the service'; end if;
  select * into l from booking_lines where id = p_line;
  if not found or l.status <> 'active' then raise exception 'Service not found or already cancelled'; end if;
  select * into b from bookings where id = l.booking_id for update;
  if b.status = 'Completed' then raise exception 'This job card is completed and locked. Use a refund, or ask a manager to reopen it.'; end if;
  if b.status in ('In Progress','Service Done') then
    if v_role <> 'manager' then raise exception 'The service has started. Only a manager can cancel a service now.'; end if;
  elsif b.status not in ('Confirmed','Arrived') then
    raise exception 'Not possible while the booking is %', b.status;
  end if;

  if p_whole and l.combo_id is not null then
    select array_agg(id), array_agg(distinct technician_id) into v_ids, v_techs
      from booking_lines where booking_id = l.booking_id and group_no = l.group_no and status = 'active';
  else
    v_ids := array[l.id]; v_techs := array[l.technician_id];
  end if;
  if not exists (select 1 from booking_lines where booking_id = l.booking_id and status = 'active' and id <> all (v_ids)) then
    raise exception 'That is the only service on this booking. Cancel the booking instead.';
  end if;

  update booking_lines set status = 'cancelled', cancel_reason = trim(p_reason), cancelled_by = auth.uid(), cancelled_at = now()
   where id = any (v_ids);
  -- the rest of a combo becomes ordinary services at their normal price
  if l.combo_id is not null and not p_whole then
    update booking_lines set combo_id = null, combo_code = null, price = list_price
     where booking_id = l.booking_id and group_no = l.group_no and status = 'active' and combo_id is not null;
  end if;
  -- free the technician's calendar if they have nothing left on this booking
  foreach t in array v_techs loop
    if not exists (select 1 from booking_lines where booking_id = l.booking_id and technician_id = t and status = 'active') then
      update booking_blocks set active = false where booking_id = l.booking_id and technician_id = t;
    end if;
  end loop;
  perform public._discount_recheck(l.booking_id);
  perform public._event(l.booking_id, 'line_cancelled', jsonb_build_object('service', l.name, 'reason', trim(p_reason), 'whole_combo', p_whole and l.combo_id is not null));
end $$;

-- ---------------------------------------------------------------------
-- Discounts: every discount needs the manager's approval; capped (settings.discount_cap)
-- ---------------------------------------------------------------------
create or replace function public.request_discount(p_booking uuid, p_pct numeric, p_reason text, p_note text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings; cfg settings; sub numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
  select * into cfg from settings where id = 1;
  if coalesce(p_pct, 0) <= 0 then
    update bookings set discount_pct = 0, discount_amount = 0, discount_status = 'none', discount_reason = null, discount_note = null,
           discount_by = null, discount_decided_by = null, discount_requested_at = null, discount_decided_at = null
     where id = p_booking returning * into b;
    perform public._event(p_booking, 'discount_removed', '{}');
    return b;
  end if;
  if p_pct > cfg.discount_cap then raise exception 'The maximum discount is % %%', round(cfg.discount_cap * 100, 1); end if;
  if not (coalesce(p_reason, '') = any (cfg.discount_reasons)) then raise exception 'Choose a discount reason from the list'; end if;
  select subtotal into sub from public.booking_totals(p_booking);
  update bookings set discount_pct = p_pct, discount_amount = round(coalesce(sub, 0) * p_pct, 2), discount_status = 'pending',
         discount_reason = p_reason, discount_note = nullif(trim(p_note), ''), discount_by = auth.uid(), discount_requested_at = now(),
         discount_decided_by = null, discount_decided_at = null
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'discount_requested', jsonb_build_object('pct', p_pct, 'reason', p_reason));
  return b;
end $$;

create or replace function public.decide_discount(p_booking uuid, p_approve boolean, p_note text default null)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings; sub numeric;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can decide a discount' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.discount_status <> 'pending' then raise exception 'There is no pending discount on this booking'; end if;
  if b.status = 'Completed' then raise exception 'This job card is completed and locked'; end if;
  select subtotal into sub from public.booking_totals(p_booking);
  if p_approve then
    update bookings set discount_status = 'approved', discount_amount = round(coalesce(sub, 0) * discount_pct, 2),
           discount_decided_by = auth.uid(), discount_decided_at = now(), discount_note = coalesce(nullif(trim(p_note), ''), discount_note)
     where id = p_booking returning * into b;
  else
    update bookings set discount_status = 'rejected', discount_amount = 0, discount_decided_by = auth.uid(), discount_decided_at = now(),
           discount_note = coalesce(nullif(trim(p_note), ''), discount_note)
     where id = p_booking returning * into b;
  end if;
  perform public._event(p_booking, case when p_approve then 'discount_approved' else 'discount_rejected' end, jsonb_build_object('note', p_note));
  return b;
end $$;

-- ---------------------------------------------------------------------
-- Payments (split across methods; each with a reference)
-- ---------------------------------------------------------------------
create or replace function public.add_payment(p_booking uuid, p_method text, p_amount numeric, p_reference text default null)
returns public.booking_payments
language plpgsql security definer set search_path = public as $$
declare b bookings; p booking_payments; v_total numeric; v_paid numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  perform public._lock_check(b, array['Arrived','In Progress','Service Done']);
  if coalesce(p_amount, 0) <= 0 then raise exception 'Enter an amount'; end if;
  select total into v_total from public.booking_totals(p_booking);
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  if v_paid + p_amount > v_total + 0.004 then raise exception 'That is more than the balance due (%)', to_char(v_total - v_paid, 'FM999990.00'); end if;
  insert into booking_payments (booking_id, method, amount, reference) values (p_booking, p_method, round(p_amount, 2), nullif(trim(p_reference), ''))
  returning * into p;
  perform public._event(p_booking, 'payment_added', jsonb_build_object('method', p_method, 'amount', p_amount));
  return p;
end $$;

create or replace function public.remove_payment(p_payment uuid)
returns void language plpgsql security definer set search_path = public as $$
declare p booking_payments; b bookings;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into p from booking_payments where id = p_payment;
  if not found then raise exception 'Payment not found'; end if;
  select * into b from bookings where id = p.booking_id for update;
  if b.status = 'Completed' then raise exception 'This job card is completed and locked. Ask a manager to reopen it.'; end if;
  delete from booking_payments where id = p_payment;
  perform public._event(p.booking_id, 'payment_removed', jsonb_build_object('method', p.method, 'amount', p.amount));
end $$;

-- ---------------------------------------------------------------------
-- Complete the job card: everything resolved and payments equal the total. Tips are recorded here.
-- p_tips: [{"method":"Card","amount":20,"split":{"<technician_id>":12,"<technician_id>":8}}]  (split is optional)
-- ---------------------------------------------------------------------
create or replace function public.complete_booking(p_booking uuid, p_invoice_no text default null, p_tips jsonb default '[]')
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings; v_total numeric; v_paid numeric; tip jsonb; v_amt numeric; v_rows record; v_left numeric; v_n int; v_i int; v_share numeric; v_sum numeric; v_w numeric; v_split jsonb; e record;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'Booking not found'; end if;
  if b.status = 'Completed' then raise exception 'Already completed'; end if;
  if b.status = 'Service Done' or (b.status = 'In Progress' and public.current_role_name() = 'manager') then null;
  else raise exception 'The technician must finish the service first (status is %)', b.status; end if;
  if exists (select 1 from booking_lines where booking_id = p_booking and not confirmed) then
    raise exception 'Confirm or reject the extra services the technician reported first';
  end if;
  if b.discount_status = 'pending' then raise exception 'A discount is waiting for manager approval'; end if;
  select total into v_total from public.booking_totals(p_booking);
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  if abs(v_total - v_paid) > 0.004 then
    raise exception 'Payments (%) must equal the total (%)', to_char(v_paid, 'FM999990.00'), to_char(v_total, 'FM999990.00');
  end if;

  delete from booking_tips where booking_id = p_booking and status = 'owed';
  for tip in select * from jsonb_array_elements(coalesce(p_tips, '[]'::jsonb)) loop
    v_amt := round((tip->>'amount')::numeric, 2);
    if v_amt is null or v_amt <= 0 then continue; end if;
    if coalesce(tip->>'method', '') not in ('Card','Bank transfer','Other') then raise exception 'Tip method must be Card, Bank transfer or Other (cash tips are not recorded)'; end if;
    v_split := tip->'split';
    if v_split is not null and v_split <> 'null'::jsonb and v_split <> '{}'::jsonb then
      select coalesce(sum(value::numeric), 0) into v_sum from jsonb_each_text(v_split);
      if abs(v_sum - v_amt) > 0.004 then raise exception 'The tip split must add up to the tip amount'; end if;
      for e in select key::uuid as tid, value::numeric as amt from jsonb_each_text(v_split) loop
        if e.amt > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, e.tid, tip->>'method', round(e.amt, 2)); end if;
      end loop;
    else
      -- default: in proportion to each technician's adjusted price on this job
      select count(*), coalesce(sum(w), 0) into v_n, v_w from (
        select technician_id, sum(price * qty) as w from booking_lines where booking_id = p_booking and status = 'active' and confirmed group by technician_id) x;
      if v_n = 0 then raise exception 'No technician to give the tip to'; end if;
      v_left := v_amt; v_i := 0;
      for v_rows in select technician_id, sum(price * qty) as w from booking_lines
                     where booking_id = p_booking and status = 'active' and confirmed group by technician_id order by technician_id loop
        v_i := v_i + 1;
        v_share := case when v_i = v_n then v_left when v_w = 0 then round(v_amt / v_n, 2) else round(v_amt * v_rows.w / v_w, 2) end;
        v_left := v_left - v_share;
        if v_share > 0 then insert into booking_tips (booking_id, technician_id, method, amount) values (p_booking, v_rows.technician_id, tip->>'method', v_share); end if;
      end loop;
    end if;
  end loop;

  update bookings set status = 'Completed', completed_at = now(), external_invoice_no = nullif(trim(p_invoice_no), '')
   where id = p_booking returning * into b;
  perform public._event(p_booking, 'completed', jsonb_build_object('total', v_total, 'invoice', p_invoice_no));
  return b;
end $$;

-- Manager reopens a completed job card (logged). Unpaid tips are cleared and recorded again at completion.
create or replace function public.reopen_booking(p_booking uuid, p_reason text)
returns public.bookings
language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a job card' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for reopening'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.status <> 'Completed' then raise exception 'This job card is not completed'; end if;
  if exists (select 1 from booking_tips where booking_id = p_booking and status = 'paid') then raise exception 'Tips for this job were already paid out'; end if;
  if exists (select 1 from booking_refunds where booking_id = p_booking and status = 'approved') then raise exception 'This job has an approved refund and cannot be reopened'; end if;
  delete from booking_tips where booking_id = p_booking;
  update bookings set status = 'Service Done', completed_at = null where id = p_booking returning * into b;
  perform public._event(p_booking, 'reopened', jsonb_build_object('reason', trim(p_reason)));
  return b;
end $$;

-- ---------------------------------------------------------------------
-- Refunds (manager approves; reverses the sale and, optionally, the tip)
-- ---------------------------------------------------------------------
create or replace function public.request_refund(p_booking uuid, p_amount numeric, p_method text, p_reason text, p_reverse_tip boolean default false)
returns public.booking_refunds
language plpgsql security definer set search_path = public as $$
declare b bookings; r booking_refunds; v_paid numeric; v_pending numeric;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or b.status <> 'Completed' then raise exception 'Refunds are only for completed job cards'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason for the refund'; end if;
  select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = p_booking;
  select coalesce(sum(amount), 0) into v_pending from booking_refunds where booking_id = p_booking and status in ('requested','approved');
  if coalesce(p_amount, 0) <= 0 or p_amount + v_pending > v_paid + 0.004 then
    raise exception 'The refund cannot be more than what was paid (still refundable: %)', to_char(v_paid - v_pending, 'FM999990.00');
  end if;
  insert into booking_refunds (booking_id, amount, method, reason, reverse_tip) values (p_booking, round(p_amount, 2), p_method, trim(p_reason), coalesce(p_reverse_tip, false))
  returning * into r;
  perform public._event(p_booking, 'refund_requested', jsonb_build_object('amount', p_amount, 'reason', trim(p_reason)));
  return r;
end $$;

create or replace function public.decide_refund(p_refund uuid, p_approve boolean, p_note text default null)
returns public.booking_refunds
language plpgsql security definer set search_path = public as $$
declare r booking_refunds;
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can decide a refund' using errcode = '42501'; end if;
  select * into r from booking_refunds where id = p_refund for update;
  if not found or r.status <> 'requested' then raise exception 'No pending refund found'; end if;
  if p_approve then
    if r.reverse_tip and exists (select 1 from booking_tips where booking_id = r.booking_id and status = 'paid') then
      raise exception 'The tip was already paid out, so it cannot be reversed here';
    end if;
    update booking_refunds set status = 'approved', decided_by = auth.uid(), decided_at = now(), decision_note = nullif(trim(p_note), '') where id = p_refund returning * into r;
    update bookings set refunded_amount = refunded_amount + r.amount where id = r.booking_id;
    if r.reverse_tip then delete from booking_tips where booking_id = r.booking_id and status = 'owed'; end if;
  else
    update booking_refunds set status = 'rejected', decided_by = auth.uid(), decided_at = now(), decision_note = nullif(trim(p_note), '') where id = p_refund returning * into r;
  end if;
  perform public._event(r.booking_id, case when p_approve then 'refund_approved' else 'refund_rejected' end, jsonb_build_object('amount', r.amount));
  return r;
end $$;

-- ---------------------------------------------------------------------
-- Permissions
-- ---------------------------------------------------------------------
revoke execute on function public._event(uuid,text,jsonb), public._discount_recheck(uuid), public._lock_check(public.bookings,text[]) from public, anon, authenticated;
do $$
declare f text;
begin
  foreach f in array array[
    'booking_totals(uuid)', 'add_line(uuid,uuid,int,uuid)', 'confirm_line(uuid,boolean)', 'cancel_line(uuid,text,boolean)',
    'request_discount(uuid,numeric,text,text)', 'decide_discount(uuid,boolean,text)', 'add_payment(uuid,text,numeric,text)',
    'remove_payment(uuid)', 'complete_booking(uuid,text,jsonb)', 'reopen_booking(uuid,text)',
    'request_refund(uuid,numeric,text,text,boolean)', 'decide_refund(uuid,boolean,text)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

alter table public.booking_payments enable row level security;
alter table public.booking_tips     enable row level security;
alter table public.booking_refunds  enable row level security;
drop policy if exists "front desk read" on public.booking_payments;
drop policy if exists "front desk read" on public.booking_refunds;
drop policy if exists "front desk read" on public.booking_tips;
drop policy if exists "technician own"  on public.booking_tips;
create policy "front desk read" on public.booking_payments for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "front desk read" on public.booking_refunds  for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "front desk read" on public.booking_tips     for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
create policy "technician own"  on public.booking_tips     for select to authenticated using (public.current_role_name() = 'technician' and technician_id = public.current_tech_id());

revoke all on public.booking_payments, public.booking_tips, public.booking_refunds from anon;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

do $$ begin alter publication supabase_realtime add table public.booking_payments; exception when others then null; end $$;
do $$ begin alter publication supabase_realtime add table public.booking_tips;     exception when others then null; end $$;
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
-- =====================================================================
-- Pelle E Capelli — Stage C: commission, dashboards data, tip payouts, daily close
-- Run once in Supabase → SQL Editor, after schema.sql and stage_b.sql. Safe to run again.
-- =====================================================================

-- ---------- configuration (effective-from dates; edited in Setup, Stage D) ----------
create table if not exists public.commission_rules (
  id             uuid primary key default gen_random_uuid(),
  technician_id  uuid references public.technicians(id) on delete cascade,   -- null = default for everyone
  effective_from date not null default date '2026-01-01',
  daily_quota    numeric(10,2) not null default 0 check (daily_quota >= 0),
  rate           numeric(6,4)  not null default 0 check (rate >= 0 and rate <= 1)
);
create table if not exists public.salon_targets (
  id             uuid primary key default gen_random_uuid(),
  effective_from date not null default date '2026-01-01',
  daily_target   numeric(10,2) not null default 0 check (daily_target >= 0),
  reception_pct  numeric(6,4)  not null default 0.01 check (reception_pct >= 0 and reception_pct <= 1)
);
alter table public.settings add column if not exists commission_after_discount boolean not null default false;

-- sample values (change them in Setup later): a default rate of 10%, each technician's existing daily quota, salon target AED 3,000/day → 1% each for reception on shift
insert into public.commission_rules (technician_id, effective_from, daily_quota, rate)
  select t.id, date '2026-01-01', t.daily_quota, 0.10 from public.technicians t
   where not exists (select 1 from public.commission_rules);
insert into public.salon_targets (effective_from, daily_target, reception_pct)
  select date '2026-01-01', 3000, 0.01 where not exists (select 1 from public.salon_targets);

-- ---------- tips payouts and daily closes ----------
create table if not exists public.tip_payouts (
  id            uuid primary key default gen_random_uuid(),
  technician_id uuid not null references public.technicians(id),
  amount        numeric(10,2) not null check (amount > 0),
  note          text,
  created_by    uuid default auth.uid(),
  created_at    timestamptz not null default now(),
  signed_by     uuid,
  signed_at     timestamptz
);
alter table public.booking_tips add column if not exists payout_id uuid references public.tip_payouts(id);

create table if not exists public.daily_closes (
  day        date primary key,
  snapshot   jsonb not null,
  note       text,
  closed_by  uuid default auth.uid(),
  closed_at  timestamptz not null default now()
);

-- ---------- helpers ----------
create or replace function public._require_staff() returns text
language plpgsql stable security definer set search_path = public as $$
declare r text := public.current_role_name();
begin
  if r is null then raise exception 'Not allowed' using errcode = '42501'; end if;
  return r;
end $$;

-- Revenue per technician per completion day: line prices before VAT, completed job cards only.
-- Refunded share is removed; the approved discount is removed only if settings.commission_after_discount.
create or replace function public._tech_revenue(p_from date, p_to date)
returns table (day date, technician_id uuid, revenue numeric, jobs int)
language sql stable security definer set search_path = public as $$
  select (b.completed_at at time zone 'Asia/Dubai')::date as day, l.technician_id,
         round(sum(l.price * l.qty
                   * case when s.commission_after_discount and b.discount_status = 'approved' and t.subtotal > 0
                          then greatest(t.subtotal - least(b.discount_amount, t.subtotal), 0) / t.subtotal else 1 end
                   * case when b.refunded_amount > 0 and t.total > 0 then 1 - least(b.refunded_amount / t.total, 1) else 1 end), 2),
         count(distinct b.id)::int
    from bookings b
    join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
    cross join settings s
    cross join lateral public.booking_totals(b.id) t
   where b.status = 'Completed'
     and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
   group by 1, 2
$$;

-- ---------- commission per technician per day ----------
create or replace function public.commission_days(p_from date, p_to date)
returns table (day date, technician_id uuid, name text, revenue numeric, jobs int, quota numeric, rate numeric, quota_met boolean, commission numeric)
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); me uuid := public.current_tech_id();
begin
  if r = 'technician' and me is null then return; end if;
  return query
  select x.day, x.technician_id, t.name, x.revenue, x.jobs, ru.daily_quota, ru.rate,
         (ru.daily_quota > 0 and x.revenue >= ru.daily_quota) or (ru.daily_quota = 0 and x.revenue > 0),
         case when (ru.daily_quota = 0 and x.revenue > 0) or (ru.daily_quota > 0 and x.revenue >= ru.daily_quota)
              then round(x.revenue * ru.rate, 2) else 0 end   -- once the quota is reached the rate applies to the FULL day total
    from public._tech_revenue(p_from, p_to) x
    join technicians t on t.id = x.technician_id
    left join lateral (select c.daily_quota, c.rate from commission_rules c
                        where (c.technician_id = x.technician_id or c.technician_id is null) and c.effective_from <= x.day
                        order by (c.technician_id is not null) desc, c.effective_from desc limit 1) ru on true
   where r <> 'technician' or x.technician_id = me
   order by x.day, t.name;
end $$;

-- ---------- reception share of the salon daily target ----------
create or replace function public.reception_bonus_days(p_from date, p_to date)
returns table (day date, user_id uuid, full_name text, salon_revenue numeric, target numeric, pct numeric, bonus numeric)
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff();
begin
  if r not in ('reception','manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  return query
  with d as (select x.day, sum(x.revenue) as rev from public._tech_revenue(p_from, p_to) x group by x.day),
       tg as (select d.day, d.rev, (select st.daily_target from salon_targets st where st.effective_from <= d.day order by st.effective_from desc limit 1) as target,
                              (select st.reception_pct from salon_targets st where st.effective_from <= d.day order by st.effective_from desc limit 1) as pct from d)
  select tg.day, p.user_id, p.full_name, tg.rev, tg.target, tg.pct,
         case when tg.target > 0 and tg.rev >= tg.target then round(tg.rev * tg.pct, 2) else 0 end
    from tg
    join profiles p on p.role = 'reception' and p.active
     and extract(dow from tg.day)::int = any (p.working_days)
     and coalesce((select ro.working from roster_overrides ro where ro.profile_id = p.user_id and ro.work_date = tg.day limit 1), true)
   order by tg.day, p.full_name;
end $$;

-- ---------- one call for the dashboard charts (role aware) ----------
create or replace function public.dashboard_data(p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); me uuid := public.current_tech_id(); res jsonb;
begin
  if r = 'technician' and me is null then return '{}'::jsonb; end if;
  select jsonb_build_object(
    'days', coalesce((
      select jsonb_agg(jsonb_build_object('day', g.day::date, 'bookings', coalesce(bk.n, 0), 'revenue', coalesce(rv.rev, 0)) order by g.day)
        from generate_series(p_from, p_to, interval '1 day') as g(day)
        left join (select (b.start_at at time zone 'Asia/Dubai')::date as day, count(distinct b.id) as n
                     from bookings b where b.status not in ('Cancelled','No Show')
                      and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to
                      and (r <> 'technician' or exists (select 1 from booking_lines l where l.booking_id = b.id and l.technician_id = me and l.status = 'active'))
                    group by 1) bk on bk.day = g.day::date
        left join (select x.day, sum(x.revenue) as rev from public._tech_revenue(p_from, p_to) x where r <> 'technician' or x.technician_id = me group by 1) rv on rv.day = g.day::date), '[]'::jsonb),
    'by_tech', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('name', t.name, 'revenue', z.rev) order by z.rev desc)
        from (select x.technician_id, sum(x.revenue) as rev from public._tech_revenue(p_from, p_to) x group by 1) z join technicians t on t.id = z.technician_id), '[]'::jsonb) end,
    'by_service', coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'revenue', q.rev) order by q.rev desc)
        from (select l.name, round(sum(l.price * l.qty), 2) as rev
                from bookings b join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
                 and (r <> 'technician' or l.technician_id = me)
               group by l.name order by 2 desc limit 8) q), '[]'::jsonb),
    'payments', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('method', m.method, 'amount', m.amt) order by m.amt desc)
        from (select p.method, sum(p.amount) as amt from booking_payments p join bookings b on b.id = p.booking_id
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1) m), '[]'::jsonb) end
  ) into res;
  return res;
end $$;

-- ---------- tips ----------
create or replace function public.pay_out_tips(p_tech uuid, p_note text default null)
returns public.tip_payouts
language plpgsql security definer set search_path = public as $$
declare v_amt numeric; po tip_payouts;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select coalesce(sum(amount), 0) into v_amt from booking_tips where technician_id = p_tech and status = 'owed';
  if v_amt <= 0 then raise exception 'There are no tips owed to this technician'; end if;
  insert into tip_payouts (technician_id, amount, note) values (p_tech, v_amt, nullif(trim(p_note), '')) returning * into po;
  update booking_tips set status = 'paid', paid_at = now(), paid_by = auth.uid(), payout_id = po.id
   where technician_id = p_tech and status = 'owed';
  return po;
end $$;

-- the owner (or a manager who did not prepare the payout) signs it off
create or replace function public.signoff_payout(p_id uuid)
returns public.tip_payouts
language plpgsql security definer set search_path = public as $$
declare po tip_payouts; r text := public.current_role_name();
begin
  if r not in ('owner','manager') then raise exception 'Only the owner or a manager can sign off a payout' using errcode = '42501'; end if;
  select * into po from tip_payouts where id = p_id for update;
  if not found then raise exception 'Payout not found'; end if;
  if po.signed_at is not null then raise exception 'Already signed off'; end if;
  if po.created_by = auth.uid() then raise exception 'A payout must be signed off by someone other than the person who prepared it'; end if;
  update tip_payouts set signed_by = auth.uid(), signed_at = now() where id = p_id returning * into po;
  return po;
end $$;

-- ---------- daily close ----------
create or replace function public.day_summary(p_day date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public.current_role_name(); v_from timestamptz; v_to timestamptz; res jsonb;
begin
  if r not in ('reception','manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  v_from := p_day::timestamp at time zone 'Asia/Dubai'; v_to := (p_day + 1)::timestamp at time zone 'Asia/Dubai';
  select jsonb_build_object(
    'day', p_day,
    'unresolved', coalesce((
      select jsonb_agg(u) from (
        select jsonb_build_object('kind', 'status', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Still ' || b.status) as u
          from bookings b where b.start_at >= v_from and b.start_at < v_to and b.status in ('Confirmed','Arrived','In Progress','Service Done')
        union all
        select jsonb_build_object('kind', 'discount', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Discount waiting for approval')
          from bookings b where b.start_at >= v_from and b.start_at < v_to and b.discount_status = 'pending'
        union all
        select jsonb_build_object('kind', 'refund', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Refund waiting for approval')
          from booking_refunds rf join bookings b on b.id = rf.booking_id where rf.status = 'requested' and rf.requested_at >= v_from and rf.requested_at < v_to
        union all
        select jsonb_build_object('kind', 'extra', 'booking_id', b.id, 'ref', b.ref, 'customer', b.customer_name, 'text', 'Extra service not confirmed')
          from bookings b where b.start_at >= v_from and b.start_at < v_to and exists (select 1 from booking_lines l where l.booking_id = b.id and l.status = 'active' and not l.confirmed)
      ) q), '[]'::jsonb),
    'counts', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb) from (select status, count(*) n from bookings where start_at >= v_from and start_at < v_to group by status) c),
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object('ref', b.ref, 'customer', b.customer_name, 'location', b.location, 'completed_at', b.completed_at,
                       'subtotal', t.subtotal, 'discount', t.discount, 'vat', t.vat, 'total', t.total, 'invoice', b.external_invoice_no,
                       'tips', (select coalesce(jsonb_agg(jsonb_build_object('technician', te2.name, 'amount', k.amt) order by te2.name), '[]'::jsonb) from (select technician_id, sum(amount) amt from booking_tips where booking_id = b.id group by 1) k join technicians te2 on te2.id = k.technician_id),
                       'pay', (select coalesce(jsonb_agg(jsonb_build_object('method', x.method, 'amount', x.amt) order by x.method), '[]'::jsonb) from (select method, sum(amount) amt from booking_payments where booking_id = b.id group by 1) x),
                       'technicians', (select string_agg(distinct te.name, ', ') from booking_lines l join technicians te on te.id = l.technician_id where l.booking_id = b.id and l.status = 'active')) order by b.completed_at)
        from bookings b cross join lateral public.booking_totals(b.id) t
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(jsonb_build_object('method', method, 'amount', amt)) from (
        select p.method, sum(p.amount) amt from booking_payments p join bookings b on b.id = p.booking_id
         where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to group by 1) m), '[]'::jsonb),
    'refunds', coalesce((select jsonb_agg(jsonb_build_object('method', method, 'amount', amt)) from (
        select rf.method, sum(rf.amount) amt from booking_refunds rf where rf.status = 'approved' and rf.decided_at >= v_from and rf.decided_at < v_to group by 1) m), '[]'::jsonb),
    'tips', coalesce((select jsonb_agg(jsonb_build_object('technician', te.name, 'method', k.method, 'amount', k.amt)) from (
        select technician_id, method, sum(amount) amt from booking_tips where created_at >= v_from and created_at < v_to group by 1, 2) k join technicians te on te.id = k.technician_id), '[]'::jsonb),
    'commission', coalesce((select jsonb_agg(jsonb_build_object('technician', c.name, 'revenue', c.revenue, 'quota', c.quota, 'rate', c.rate, 'met', c.quota_met, 'commission', c.commission))
                              from public.commission_days(p_day, p_day) c), '[]'::jsonb),
    'reception', coalesce((select jsonb_agg(jsonb_build_object('name', x.full_name, 'salon_revenue', x.salon_revenue, 'target', x.target, 'bonus', x.bonus))
                              from public.reception_bonus_days(p_day, p_day) x), '[]'::jsonb),
    'closed', (select jsonb_build_object('closed_at', c.closed_at, 'note', c.note) from daily_closes c where c.day = p_day)
  ) into res;
  return res;
end $$;

create or replace function public.close_day(p_day date, p_note text default null)
returns public.daily_closes
language plpgsql security definer set search_path = public as $$
declare s jsonb; c daily_closes;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_day > (now() at time zone 'Asia/Dubai')::date then raise exception 'A future day cannot be closed'; end if;
  if exists (select 1 from daily_closes where day = p_day) then raise exception 'This day is already closed'; end if;
  s := public.day_summary(p_day);
  if jsonb_array_length(s->'unresolved') > 0 then raise exception 'Resolve the % open item(s) first', jsonb_array_length(s->'unresolved'); end if;
  insert into daily_closes (day, snapshot, note) values (p_day, s - 'closed', nullif(trim(p_note), '')) returning * into c;
  return c;
end $$;

create or replace function public.reopen_day(p_day date)
returns void language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Only a manager can reopen a closed day' using errcode = '42501'; end if;
  delete from daily_closes where day = p_day;
  if not found then raise exception 'That day is not closed'; end if;
end $$;

-- ---------- security ----------
alter table public.commission_rules enable row level security;
alter table public.salon_targets    enable row level security;
alter table public.tip_payouts      enable row level security;
alter table public.daily_closes     enable row level security;
drop policy if exists "staff read"  on public.commission_rules; create policy "staff read"  on public.commission_rules for select to authenticated using (public.current_role_name() in ('reception','manager','owner') or (public.current_role_name() = 'technician' and (technician_id = public.current_tech_id() or technician_id is null)));
drop policy if exists "manager write" on public.commission_rules; create policy "manager write" on public.commission_rules for all to authenticated using (public.current_role_name() = 'manager') with check (public.current_role_name() = 'manager');
drop policy if exists "staff read"  on public.salon_targets; create policy "staff read"  on public.salon_targets for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));
drop policy if exists "manager write" on public.salon_targets; create policy "manager write" on public.salon_targets for all to authenticated using (public.current_role_name() = 'manager') with check (public.current_role_name() = 'manager');
drop policy if exists "staff read"  on public.tip_payouts; create policy "staff read"  on public.tip_payouts for select to authenticated using (public.current_role_name() in ('reception','manager','owner') or (public.current_role_name() = 'technician' and technician_id = public.current_tech_id()));
drop policy if exists "staff read"  on public.daily_closes; create policy "staff read"  on public.daily_closes for select to authenticated using (public.current_role_name() in ('reception','manager','owner'));

grant select, insert, update, delete on public.commission_rules, public.salon_targets, public.tip_payouts, public.daily_closes to authenticated;
grant execute on function public.commission_days(date, date), public.reception_bonus_days(date, date), public.dashboard_data(date, date),
  public.pay_out_tips(uuid, text), public.signoff_payout(uuid), public.day_summary(date), public.close_day(date, text), public.reopen_day(date) to authenticated;
do $$ begin alter publication supabase_realtime add table public.tip_payouts; exception when others then null; end $$;
