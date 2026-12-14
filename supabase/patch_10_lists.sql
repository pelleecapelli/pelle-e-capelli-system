-- Patch 10: configurable lists (payment methods, cancellation / no-show reasons).
-- Safe to run more than once.

alter table public.settings add column if not exists payment_methods text[] not null default array['Cash','Card','Bank transfer','Other'];
alter table public.settings add column if not exists cancel_reasons  text[] not null default array['Customer cancelled','No answer','Technician unavailable','Weather','Other'];

-- Cash and Card must always exist: the reports and the daily close rely on them.
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'settings_methods_core') then
    alter table public.settings add constraint settings_methods_core check (payment_methods @> array['Cash','Card']);
  end if;
end $$;

-- The old fixed lists of methods on the three tables are replaced by one check against the settings.
do $$ declare c record; begin
  for c in select con.conname, rel.relname from pg_constraint con join pg_class rel on rel.oid = con.conrelid
           where rel.relnamespace = 'public'::regnamespace and rel.relname in ('booking_payments','booking_refunds','booking_tips')
             and con.contype = 'c' and pg_get_constraintdef(con.oid) ilike '%method%'
  loop execute format('alter table public.%I drop constraint %I', c.relname, c.conname); end loop;
end $$;

create or replace function public._check_method() returns trigger language plpgsql as $$
declare v_list text[];
begin
  select payment_methods into v_list from public.settings where id = 1;
  if tg_table_name = 'booking_tips' then
    if new.method = 'Cash' then raise exception 'Cash tips are not recorded'; end if;
  end if;
  if not (new.method = any (coalesce(v_list, array['Cash','Card','Bank transfer','Other']))) then
    raise exception 'Payment method "%" is not in the list (Setup → Lists & options)', new.method;
  end if;
  return new;
end $$;

drop trigger if exists trg_check_method on public.booking_payments;
create trigger trg_check_method before insert on public.booking_payments for each row execute function public._check_method();
drop trigger if exists trg_check_method on public.booking_refunds;
create trigger trg_check_method before insert on public.booking_refunds for each row execute function public._check_method();
drop trigger if exists trg_check_method on public.booking_tips;
create trigger trg_check_method before insert on public.booking_tips for each row execute function public._check_method();

-- complete_booking had the tip methods written into it; make it use the list instead.
do $$ declare d text; old text := $q$not in ('Card','Bank transfer','Other')$q$; new text := $q$= 'Cash' or not ((tip->>'method') = any (coalesce((select payment_methods from public.settings where id = 1), array[]::text[])))$q$;
begin
  select pg_get_functiondef('public.complete_booking(uuid,text,jsonb)'::regprocedure) into d;
  if position('coalesce(tip->>''method'', '''') ' || old in d) > 0 then
    d := replace(d, 'coalesce(tip->>''method'', '''') ' || old, 'coalesce(tip->>''method'', '''') ' || new);
    d := replace(d, 'Tip method must be Card, Bank transfer or Other (cash tips are not recorded)', 'Choose a tip method from the list (cash tips are not recorded)');
    execute d;
  elsif position('payment_methods' in d) = 0 then
    raise exception 'complete_booking was not in the expected form - send this message to Claude';
  end if;
end $$;

-- The salon logo (a small picture stored as text, uploaded in Setup -> Salon settings).
alter table public.settings add column if not exists logo text;
