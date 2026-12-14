-- Patch 24: absences on the Roster (type + a group id so one range can be cancelled together).
-- Run Patch 23 first. Safe to run more than once.
alter table public.roster_overrides add column if not exists absence_type  text;
alter table public.roster_overrides add column if not exists absence_group uuid;
do $$ begin
  alter table public.roster_overrides add constraint roster_absence_type_chk
    check (absence_type is null or absence_type in ('Annual leave', 'Sick leave', 'Unpaid leave', 'Other'));
exception when duplicate_object then null; end $$;
create index if not exists roster_absence_group_idx on public.roster_overrides (absence_group) where absence_group is not null;

insert into public.patch_log (patch, name) values (24, 'Absences on the roster') on conflict (patch) do nothing;
