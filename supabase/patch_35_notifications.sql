-- Patch 35: notifications (in-app bell + phone push). Safe to run twice.
-- Who gets what:
--   manager:   discount waiting, refund waiting, tips payout waiting for sign-off
--   reception: extra reported, price proposed, customer ready to pay, technician note
--   reception + manager: the day is not closed 30 minutes after closing time
-- The person who did the action is never notified about it.

create table if not exists public.notifications (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  tag         text not null,
  title       text not null,
  body        text,
  link        text,
  booking_id  uuid,
  dedupe_key  text,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc);
create unique index if not exists notifications_dedupe_idx on public.notifications (user_id, dedupe_key) where dedupe_key is not null;
alter table public.notifications enable row level security;
drop policy if exists "own notifications" on public.notifications;
create policy "own notifications" on public.notifications for select to authenticated using (user_id = auth.uid());
revoke all on public.notifications from anon, authenticated;
grant select on public.notifications to authenticated;

create table if not exists public.push_subscriptions (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  endpoint   text not null unique,
  p256dh     text not null,
  auth       text not null,
  label      text,
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
drop policy if exists "own push subscriptions" on public.push_subscriptions;
create policy "own push subscriptions" on public.push_subscriptions for select to authenticated using (user_id = auth.uid());
revoke all on public.push_subscriptions from anon, authenticated;
grant select on public.push_subscriptions to authenticated;

-- where to send the push (filled in once by the owner, never in the repository)
create table if not exists public.push_config (
  id     int primary key default 1 check (id = 1),
  url    text,
  secret text
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;

do $$ begin alter publication supabase_realtime add table public.notifications; exception when others then null; end $$;

-- ---------- creating notifications ----------
drop function if exists public._notify(text[], text, text, text, text, uuid, text);
create or replace function public._notify(p_roles text[], p_tag text, p_title text, p_body text, p_link text, p_booking uuid default null, p_key text default null, p_skip_actor boolean default true)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into notifications (user_id, tag, title, body, link, booking_id, dedupe_key)
  select p.user_id, p_tag, p_title, p_body, p_link, p_booking, p_key
    from profiles p
   where p.active and p.role = any (p_roles) and (not p_skip_actor or p.user_id is distinct from auth.uid())
  on conflict (user_id, dedupe_key) where dedupe_key is not null do nothing;
end $$;

create or replace function public._who(p_user uuid) returns text language sql stable security definer set search_path = public as
$$ select coalesce(nullif(trim(full_name), ''), initcap(role)) from profiles where user_id = p_user $$;

create or replace function public._tr_notify_discount() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform _notify(array['manager'], 'approve', 'Discount waiting',
    new.ref || ' · ' || new.customer_name || ' · ' || round(coalesce(new.discount_pct, 0) * 100)::text || '%' ||
    case when coalesce(new.discount_reason, '') <> '' then ' · "' || new.discount_reason || '"' else '' end,
    '#/jobcards/' || new.id, new.id);
  return new;
end $$;
drop trigger if exists notify_discount on public.bookings;
create trigger notify_discount after update of discount_status on public.bookings
  for each row when (new.discount_status = 'pending' and old.discount_status is distinct from 'pending') execute function public._tr_notify_discount();

create or replace function public._tr_notify_refund() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  select * into b from bookings where id = new.booking_id;
  perform _notify(array['manager'], 'approve', 'Refund waiting',
    b.ref || ' · ' || b.customer_name || ' · AED ' || to_char(new.amount, 'FM999990.00') || ' · "' || new.reason || '"', '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_refund on public.booking_refunds;
create trigger notify_refund after insert on public.booking_refunds
  for each row when (new.status = 'requested') execute function public._tr_notify_refund();

create or replace function public._tr_notify_payout() returns trigger language plpgsql security definer set search_path = public as $$
declare t text;
begin
  select name into t from technicians where id = new.technician_id;
  perform _notify(array['manager'], 'signoff', 'Tips payout waiting',
    coalesce(t, 'Technician') || ' · AED ' || to_char(new.amount, 'FM999990.00') || ' · prepared by ' || coalesce(_who(new.created_by), 'staff'), '#/team');
  return new;
end $$;
drop trigger if exists notify_payout on public.tip_payouts;
create trigger notify_payout after insert on public.tip_payouts
  for each row when (new.signed_at is null) execute function public._tr_notify_payout();

create or replace function public._tr_notify_extra() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; t text;
begin
  select * into b from bookings where id = new.booking_id; select name into t from technicians where id = new.technician_id;
  perform _notify(array['reception'], 'extra', coalesce(t, 'A technician') || ' reported an extra',
    new.name || ' on ' || b.ref || ' · ' || b.customer_name || case when new.confirmed then '' else ' · needs confirming' end, '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_extra on public.booking_lines;
create trigger notify_extra after insert on public.booking_lines
  for each row when (new.kind = 'additional' and new.reported_by = 'technician') execute function public._tr_notify_extra();

create or replace function public._tr_notify_price() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings; t text;
begin
  select * into b from bookings where id = new.booking_id; select name into t from technicians where id = new.technician_id;
  perform _notify(array['reception'], 'price', coalesce(t, 'A technician') || ' proposed a price',
    new.name || ' AED ' || to_char(new.proposed_price, 'FM999990.00') || ' (starting price AED ' || to_char(new.list_price, 'FM999990.00') || ')' ||
    case when coalesce(new.proposed_reason, '') <> '' then ' · "' || new.proposed_reason || '"' else '' end || ' · ' || b.ref, '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_price on public.booking_lines;
create trigger notify_price after update of proposed_price on public.booking_lines
  for each row when (new.proposed_price is not null and new.proposed_price is distinct from old.proposed_price) execute function public._tr_notify_price();

create or replace function public._tr_notify_ready() returns trigger language plpgsql security definer set search_path = public as $$
declare v_total numeric;
begin
  select total into v_total from booking_totals(new.id);
  perform _notify(array['reception'], 'ready', new.customer_name || ' is done',
    'All technicians finished · ' || new.ref || coalesce(' · AED ' || to_char(v_total, 'FM999990.00'), ''), '#/jobcards/' || new.id, new.id);
  return new;
end $$;
drop trigger if exists notify_ready on public.bookings;
create trigger notify_ready after update of status on public.bookings
  for each row when (new.status = 'Service Done' and old.status is distinct from 'Service Done') execute function public._tr_notify_ready();

create or replace function public._tr_notify_note() returns trigger language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  select * into b from bookings where id = new.booking_id;
  perform _notify(array['reception'], 'note', 'Note from ' || new.author_name,
    '"' || left(new.body, 140) || case when length(new.body) > 140 then '…' else '' end || '" · ' || b.ref, '#/jobcards/' || b.id, b.id);
  return new;
end $$;
drop trigger if exists notify_note on public.booking_notes;
create trigger notify_note after insert on public.booking_notes
  for each row when (new.author_role = 'technician') execute function public._tr_notify_note();

-- ---------- day reminder + clean-up (runs every 10 minutes by pg_cron, and when the app is open) ----------
create or replace function public.notifications_tick() returns void language plpgsql security definer set search_path = public as $$
declare s settings; d date := (now() at time zone 'Asia/Dubai')::date; due timestamptz;
begin
  select * into s from settings where id = 1;
  due := ((d + s.close_time) at time zone 'Asia/Dubai') + interval '30 minutes';
  if now() >= due and not exists (select 1 from daily_closes where day = d)
     and exists (select 1 from bookings b where (b.start_at at time zone 'Asia/Dubai')::date = d and b.status not in ('Cancelled', 'No Show')) then
    perform _notify(array['reception', 'manager'], 'reminder', 'Day not closed',
      'Today is still open (closing time ' || to_char(s.close_time, 'HH24:MI') || ')', '#/closing', null, 'day:' || d, false);
  end if;
  delete from notifications where created_at < now() - interval '30 days';
end $$;

-- ---------- what the app calls ----------
create or replace function public.notifications_mark_read(p_ids uuid[] default null) returns void
language sql security definer set search_path = public as
$$ update notifications set read_at = now() where user_id = auth.uid() and read_at is null and (p_ids is null or id = any (p_ids)) $$;

create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_label text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not allowed' using errcode = '42501'; end if;
  insert into push_subscriptions (user_id, endpoint, p256dh, auth, label) values (auth.uid(), p_endpoint, p_p256dh, p_auth, left(p_label, 80))
  on conflict (endpoint) do update set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label;
end $$;

create or replace function public.push_unsubscribe(p_endpoint text) returns void
language sql security definer set search_path = public as
$$ delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid() $$;

-- ---------- phone push: ask the send-push function to deliver each new notification ----------
create or replace function public._push_notify() returns trigger language plpgsql security definer set search_path = public as $$
declare c push_config;
begin
  select * into c from push_config where id = 1;
  if c.url is null or c.secret is null then return new; end if;
  if not exists (select 1 from push_subscriptions where user_id = new.user_id) then return new; end if;
  begin
    perform net.http_post(url := c.url, headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', c.secret),
                          body := jsonb_build_object('notification_id', new.id));
  exception when others then null;
  end;
  return new;
end $$;
drop trigger if exists push_notify on public.notifications;
create trigger push_notify after insert on public.notifications for each row execute function public._push_notify();

do $$ begin create extension if not exists pg_net; exception when others then raise notice 'pg_net not available: %', sqlerrm; end $$;
do $$ begin
  create extension if not exists pg_cron;
  perform cron.schedule('notifications-tick', '*/10 * * * *', 'select public.notifications_tick()');
exception when others then raise notice 'pg_cron not available (the app still runs the reminder while it is open): %', sqlerrm;
end $$;

revoke execute on function public._notify(text[], text, text, text, text, uuid, text, boolean), public._who(uuid), public._push_notify(),
  public._tr_notify_discount(), public._tr_notify_refund(), public._tr_notify_payout(), public._tr_notify_extra(),
  public._tr_notify_price(), public._tr_notify_ready(), public._tr_notify_note() from public, anon, authenticated;
revoke execute on function public.notifications_tick(), public.notifications_mark_read(uuid[]), public.push_subscribe(text, text, text, text), public.push_unsubscribe(text) from public, anon;
grant execute on function public.notifications_tick(), public.notifications_mark_read(uuid[]), public.push_subscribe(text, text, text, text), public.push_unsubscribe(text) to authenticated;

insert into public.patch_log (patch, name) values (35, 'Notifications (bell and phone push)') on conflict (patch) do nothing;
notify pgrst, 'reload schema';
