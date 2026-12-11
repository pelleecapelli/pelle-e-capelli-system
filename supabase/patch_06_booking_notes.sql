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
