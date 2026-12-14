-- Patch 14: audit log (who changed what, and when). Safe to run more than once.
create table if not exists public.audit_log (
  id         uuid primary key default gen_random_uuid(),
  at         timestamptz not null default now(),
  actor      uuid,
  actor_name text,
  area       text not null,          -- setup | staff | customers | close | jobs | system
  action     text not null,
  detail     jsonb not null default '{}'
);
create index if not exists audit_log_at_idx on public.audit_log (at desc);
grant select on public.audit_log to authenticated;
grant all on public.audit_log to service_role;
alter table public.audit_log enable row level security;
drop policy if exists "managers and owner read" on public.audit_log;
create policy "managers and owner read" on public.audit_log for select to authenticated using (public.current_role_name() in ('manager','owner'));

create or replace function public._audit(p_area text, p_action text, p_detail jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into audit_log (actor, actor_name, area, action, detail)
  values (auth.uid(), coalesce((select full_name from profiles where user_id = auth.uid()), case when auth.uid() is null then 'SQL editor' else 'Unknown' end), p_area, p_action, coalesce(p_detail, '{}'::jsonb));
end $$;

-- one trigger function for the setup tables: records only the columns that changed
create or replace function public._audit_row() returns trigger
language plpgsql security definer set search_path = public as $$
declare o jsonb; n jsonb; k text; d jsonb := '{}'::jsonb; area text; label text; row_ jsonb;
begin
  area := case TG_TABLE_NAME when 'customers' then 'customers' else 'setup' end;
  row_ := to_jsonb(case when TG_OP = 'DELETE' then old else new end);
  label := coalesce(row_->>'name', row_->>'salon_name', row_->>'code', row_->>'effective_from', TG_TABLE_NAME);
  if TG_OP = 'UPDATE' then
    o := to_jsonb(old); n := to_jsonb(new);
    for k in select jsonb_object_keys(n) loop
      if k in ('logo','created_at') then
        if o->k is distinct from n->k and k = 'logo' then d := d || jsonb_build_object('logo', jsonb_build_array('', 'changed')); end if;
      elsif o->k is distinct from n->k then
        d := d || jsonb_build_object(k, jsonb_build_array(left(coalesce(o->>k, ''), 80), left(coalesce(n->>k, ''), 80)));
      end if;
    end loop;
    if d = '{}'::jsonb then return new; end if;
  end if;
  perform public._audit(area, lower(TG_OP) || ' ' || TG_TABLE_NAME, jsonb_build_object('item', label, 'changes', d));
  return case when TG_OP = 'DELETE' then old else new end;
end $$;

do $$
declare t text;
begin
  foreach t in array array['services','combos','combo_items','commission_rules','salon_targets','settings','technicians','technician_services','areas','customers'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists trg_audit on public.%I', t);
      execute format('create trigger trg_audit after %s on public.%I for each row execute function public._audit_row()', case when t = 'customers' then 'update or delete' else 'insert or update or delete' end, t);
    end if;
  end loop;
end $$;

create or replace function public.audit_list(p_area text default null, p_limit int default 200)
returns setof public.audit_log language plpgsql stable security definer set search_path = public as $$
begin
  if public.current_role_name() not in ('manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  return query select * from audit_log a where (p_area is null or a.area = p_area) order by a.at desc limit least(greatest(p_limit, 1), 500);
end $$;
grant execute on function public.audit_list(text, int) to authenticated;

-- the Staff screen records account changes it makes through the staff-admin function
create or replace function public.audit_staff(p_user uuid, p_action text, p_detail jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
begin
  if public.current_role_name() <> 'manager' then raise exception 'Not allowed' using errcode = '42501'; end if;
  perform public._audit('staff', p_action, jsonb_build_object('item', coalesce((select full_name from profiles where user_id = p_user), p_user::text)) || coalesce(p_detail, '{}'::jsonb));
end $$;
grant execute on function public.audit_staff(uuid, text, jsonb) to authenticated;
revoke execute on function public._audit(text, text, jsonb), public._audit_row() from public, anon, authenticated;
