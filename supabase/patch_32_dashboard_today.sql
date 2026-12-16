-- Patch 32: revenue by technician against target, and an hourly view for the dashboard Today button
-- Safe to run more than once. Needs patch 31.

CREATE OR REPLACE FUNCTION public.dashboard_data(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
        left join (select x.day, sum(x.revenue) as rev from public._net_revenue(p_from, p_to) x where r <> 'technician' or x.technician_id = me group by 1) rv on rv.day = g.day::date), '[]'::jsonb),
    'by_tech', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'revenue', q.rev, 'target', q.target) order by q.rev desc, q.name)
        from (select t.name, coalesce(z.rev, 0) as rev,
                     coalesce((select sum(coalesce(ru.daily_quota, 0))
                                 from generate_series(p_from, p_to, interval '1 day') g(d)
                                 left join lateral (select c.daily_quota from commission_rules c
                                                     where (c.technician_id = t.id or c.technician_id is null) and c.effective_from <= g.d::date
                                                     order by (c.technician_id is not null) desc, c.effective_from desc limit 1) ru on true
                                where public.works_on(t.id, g.d::date)), 0) as target
                from technicians t
                left join (select x.technician_id, sum(x.revenue) as rev from public._net_revenue(p_from, p_to) x group by 1) z on z.technician_id = t.id
               where t.active or z.rev > 0) q
       where q.rev > 0 or q.target > 0), '[]'::jsonb) end,
    'by_service', coalesce((
      select jsonb_agg(jsonb_build_object('name', q.name, 'revenue', q.rev) order by q.rev desc)
        from (select l.name, round(sum(l.price * l.qty
                       * case when b.discount_status = 'approved' and t.subtotal > 0 then greatest(t.subtotal - least(b.discount_amount, t.subtotal), 0) / t.subtotal else 1 end
                       * case when b.refunded_amount > 0 and t.total > 0 then 1 - least(b.refunded_amount / t.total, 1) else 1 end), 2) as rev
                from bookings b join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
                cross join lateral public.booking_totals(b.id) t
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
                 and (r <> 'technician' or l.technician_id = me)
               group by l.name order by 2 desc limit 8) q), '[]'::jsonb),
    'payments', case when r = 'technician' then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('method', m.method, 'amount', m.amt) order by m.amt desc)
        from (select p.method, sum(p.amount) as amt from booking_payments p join bookings b on b.id = p.booking_id
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1) m), '[]'::jsonb) end
  ) into res;
  return res;
end $function$;

-- Revenue by hour (before VAT, as invoiced) for one day and for the same weekday a week earlier
create or replace function public.dashboard_hourly(p_day date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); me uuid := public.current_tech_id();
begin
  if r = 'technician' and me is null then return '{}'::jsonb; end if;
  return (
    select jsonb_build_object(
      'today', coalesce(jsonb_agg(jsonb_build_object('hour', h.hr, 'revenue', h.cur) order by h.hr), '[]'::jsonb),
      'previous', coalesce(jsonb_agg(jsonb_build_object('hour', h.hr, 'revenue', h.prev) order by h.hr), '[]'::jsonb))
      from (select g.hr,
                   coalesce(sum(b.net) filter (where b.day = p_day), 0) as cur,
                   coalesce(sum(b.net) filter (where b.day = p_day - 7), 0) as prev
              from generate_series(0, 23) g(hr)
              left join (select (bk.completed_at at time zone 'Asia/Dubai')::date as day,
                                extract(hour from bk.completed_at at time zone 'Asia/Dubai')::int as hr,
                                (t.subtotal - case when bk.discount_status = 'approved' then least(bk.discount_amount, t.subtotal) else 0 end)
                                  * case when bk.refunded_amount > 0 and t.total > 0 then 1 - least(bk.refunded_amount / t.total, 1) else 1 end as net
                           from bookings bk cross join lateral public.booking_totals(bk.id) t
                          where bk.status = 'Completed'
                            and (bk.completed_at at time zone 'Asia/Dubai')::date in (p_day, p_day - 7)
                            and (r <> 'technician' or exists (select 1 from booking_lines l where l.booking_id = bk.id and l.technician_id = me and l.status = 'active'))) b
                     on b.hr = g.hr
             group by g.hr) h);
end $$;
revoke all on function public.dashboard_hourly(date) from public, anon;
grant execute on function public.dashboard_hourly(date) to authenticated;

insert into public.patch_log (patch, name) values (32, 'Dashboard Today view and technician targets') on conflict (patch) do nothing;

notify pgrst, 'reload schema';
