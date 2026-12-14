-- Patch 13: extra figures for the redesigned dashboard (front desk and owner only)
create or replace function public.dashboard_extra(p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public._require_staff(); res jsonb;
begin
  if r not in ('reception','manager','owner') then return '{}'::jsonb; end if;
  select jsonb_build_object(
    'completed', (select count(*) from bookings b where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to),
    'lost', (select count(*) from bookings b where b.status in ('Cancelled','No Show') and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to),
    'new_customers', (select count(*) from customers c where (c.created_at at time zone 'Asia/Dubai')::date between p_from and p_to),
    'status', coalesce((select jsonb_agg(jsonb_build_object('status', s.status, 'n', s.n) order by s.n desc)
        from (select b.status, count(*) as n from bookings b where (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1) s), '[]'::jsonb),
    'categories', coalesce((select jsonb_agg(jsonb_build_object('name', q.cat, 'revenue', q.rev) order by q.rev desc)
        from (select coalesce(sv.category, 'Other') as cat, round(sum(l.price * l.qty), 2) as rev
                from bookings b join booking_lines l on l.booking_id = b.id and l.status = 'active' and l.confirmed
                left join services sv on sv.id = l.service_id
               where b.status = 'Completed' and (b.completed_at at time zone 'Asia/Dubai')::date between p_from and p_to
               group by 1) q), '[]'::jsonb),
    'heat', coalesce((select jsonb_agg(jsonb_build_object('dow', h.dow, 'hour', h.hr, 'n', h.n))
        from (select extract(dow from b.start_at at time zone 'Asia/Dubai')::int as dow, extract(hour from b.start_at at time zone 'Asia/Dubai')::int as hr, count(*) as n
                from bookings b where b.status not in ('Cancelled','No Show') and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to group by 1, 2) h), '[]'::jsonb),
    'weeks', coalesce((select jsonb_agg(jsonb_build_object('week', w.wk, 'new', w.nw, 'returning', w.rt) order by w.wk)
        from (select x.wk, count(*) filter (where date_trunc('week', fb.f at time zone 'Asia/Dubai')::date = x.wk) as nw,
                     count(*) filter (where date_trunc('week', fb.f at time zone 'Asia/Dubai')::date <> x.wk) as rt
                from (select distinct date_trunc('week', b.start_at at time zone 'Asia/Dubai')::date as wk, b.customer_id
                        from bookings b where b.status not in ('Cancelled','No Show') and (b.start_at at time zone 'Asia/Dubai')::date between p_from and p_to) x
                join (select customer_id, min(start_at) as f from bookings where status not in ('Cancelled','No Show') group by 1) fb on fb.customer_id = x.customer_id
               group by x.wk) w), '[]'::jsonb)
  ) into res;
  return res;
end $$;
grant execute on function public.dashboard_extra(date, date) to authenticated;
