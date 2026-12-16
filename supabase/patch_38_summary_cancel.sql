-- Patch 38: day summary and cancellation fixes.
--  1. The day summary counted "Completed" by the booking date but listed the jobs by completion date, so the two could disagree.
--     Completed is now counted by the day it was completed, the same as the list and the payments.
--  2. A booking that holds payments can no longer be cancelled or marked no-show (remove or refund the payment first),
--     so money is never left sitting on a dead booking.
-- Safe to run more than once.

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
    'counts', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb) from (
        select status, count(*) n from bookings where status <> 'Completed' and start_at >= v_from and start_at < v_to group by status
        union all
        select 'Completed', count(*) from bookings where status = 'Completed' and completed_at >= v_from and completed_at < v_to having count(*) > 0) c),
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

grant execute on function public.day_summary(date) to authenticated;

create or replace function public._tr_no_cancel_with_payment() returns trigger language plpgsql security definer set search_path = public as $$
declare v_paid numeric;
begin
  if new.status in ('Cancelled','No Show') and old.status is distinct from new.status then
    select coalesce(sum(amount), 0) into v_paid from booking_payments where booking_id = new.id;
    if v_paid > 0 then
      raise exception 'AED % was taken on this booking. Remove the payment (or refund it) before cancelling', to_char(v_paid, 'FM999990.00');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists no_cancel_with_payment on public.bookings;
create trigger no_cancel_with_payment before update of status on public.bookings for each row execute function public._tr_no_cancel_with_payment();

insert into public.patch_log (patch, name) values (38, 'Day summary counts and no cancelling with payments') on conflict (patch) do nothing;
