-- Patch 09: data for the Reports page (reception, manager and owner only). Safe to run more than once.
create or replace function public.report_data(p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r text := public.current_role_name(); v_from timestamptz; v_to timestamptz; res jsonb;
begin
  if r not in ('reception','manager','owner') then raise exception 'Not allowed' using errcode = '42501'; end if;
  if p_to < p_from or p_to - p_from > 800 then raise exception 'Choose a valid date range'; end if;
  v_from := p_from::timestamp at time zone 'Asia/Dubai'; v_to := (p_to + 1)::timestamp at time zone 'Asia/Dubai';
  select jsonb_build_object(
    'jobs', coalesce((
      select jsonb_agg(jsonb_build_object('id', b.id, 'ref', b.ref, 'day', (b.completed_at at time zone 'Asia/Dubai')::date, 'customer_id', b.customer_id,
               'customer', b.customer_name, 'phone', c.phone, 'location', b.location, 'subtotal', t.subtotal, 'discount', t.discount, 'vat', t.vat, 'total', t.total,
               'tips', (select coalesce(sum(k.amount), 0) from booking_tips k where k.booking_id = b.id),
               'technicians', (select string_agg(distinct te.name, ', ') from booking_lines l join technicians te on te.id = l.technician_id where l.booking_id = b.id and l.status = 'active'),
               'pay', (select coalesce(jsonb_agg(jsonb_build_object('method', x.method, 'amount', x.amt) order by x.method), '[]'::jsonb) from (select method, sum(amount) amt from booking_payments where booking_id = b.id group by 1) x),
               'tips_by', (select coalesce(jsonb_agg(jsonb_build_object('technician', te2.name, 'amount', k.amt) order by te2.name), '[]'::jsonb) from (select technician_id, sum(amount) amt from booking_tips where booking_id = b.id group by 1) k join technicians te2 on te2.id = k.technician_id),
               'prior', exists (select 1 from bookings o where o.customer_id = b.customer_id and o.status = 'Completed' and o.completed_at < v_from)) order by b.completed_at)
        from bookings b left join customers c on c.id = b.customer_id cross join lateral public.booking_totals(b.id) t
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to), '[]'::jsonb),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object('booking_id', l.booking_id, 'name', l.name, 'category', coalesce(s.category, case when l.combo_id is not null then 'Combos' else 'Other' end),
               'technician_id', l.technician_id, 'technician', te.name, 'qty', l.qty, 'amount', l.price * l.qty))
        from booking_lines l join bookings b on b.id = l.booking_id join technicians te on te.id = l.technician_id left join services s on s.id = l.service_id
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to and l.status = 'active' and l.confirmed), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('day', (b.completed_at at time zone 'Asia/Dubai')::date, 'method', p.method, 'amount', p.amount))
        from booking_payments p join bookings b on b.id = p.booking_id
       where b.status = 'Completed' and b.completed_at >= v_from and b.completed_at < v_to), '[]'::jsonb),
    'refunds', coalesce((
      select jsonb_agg(jsonb_build_object('day', (rf.decided_at at time zone 'Asia/Dubai')::date, 'ref', b.ref, 'customer', b.customer_name, 'method', rf.method, 'amount', rf.amount, 'reason', rf.reason))
        from booking_refunds rf join bookings b on b.id = rf.booking_id
       where rf.status = 'approved' and rf.decided_at >= v_from and rf.decided_at < v_to), '[]'::jsonb),
    'tips', coalesce((
      select jsonb_agg(jsonb_build_object('technician', te.name, 'method', k.method, 'amount', k.amount))
        from booking_tips k join technicians te on te.id = k.technician_id
       where k.created_at >= v_from and k.created_at < v_to), '[]'::jsonb),
    'bookings', coalesce((
      select jsonb_agg(jsonb_build_object('ref', b.ref, 'status', b.status, 'day', (b.start_at at time zone 'Asia/Dubai')::date,
               'dow', extract(dow from b.start_at at time zone 'Asia/Dubai')::int, 'hour', extract(hour from b.start_at at time zone 'Asia/Dubai')::int,
               'location', b.location, 'customer', b.customer_name, 'phone', c.phone))
        from bookings b left join customers c on c.id = b.customer_id
       where b.start_at >= v_from and b.start_at < v_to), '[]'::jsonb),
    'customers', coalesce((
      select jsonb_agg(jsonb_build_object('name', c.name, 'phone', c.phone, 'created', (c.created_at at time zone 'Asia/Dubai')::date, 'blacklisted', c.blacklisted,
               'reason', c.blacklist_reason, 'since', (c.blacklisted_at at time zone 'Asia/Dubai')::date, 'visits', coalesce(a.visits, 0), 'spent', coalesce(a.spent, 0), 'last_visit', a.last_visit))
        from customers c
        left join lateral (select count(*) visits, coalesce(sum(t.total), 0) spent, (max(o.completed_at) at time zone 'Asia/Dubai')::date last_visit
                             from bookings o cross join lateral public.booking_totals(o.id) t where o.customer_id = c.id and o.status = 'Completed') a on true
       where coalesce(a.visits, 0) > 0 or c.blacklisted), '[]'::jsonb)
  ) into res;
  return res;
end $$;
grant execute on function public.report_data(date, date) to authenticated;
