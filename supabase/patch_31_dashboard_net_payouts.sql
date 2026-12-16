-- Patch 31: dashboard revenue is shown as invoiced; payouts prepared by a manager or the owner need no second sign-off
-- Safe to run more than once.

-- 1. Revenue as invoiced: approved discount always removed, refunded share removed (commission keeps using _tech_revenue and its own setting)
CREATE OR REPLACE FUNCTION public._net_revenue(p_from date, p_to date)
 RETURNS TABLE(day date, technician_id uuid, revenue numeric, jobs integer)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  select (b.completed_at at time zone 'Asia/Dubai')::date as day, l.technician_id,
         round(sum(l.price * l.qty
                   * case when b.discount_status = 'approved' and t.subtotal > 0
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
$function$;
revoke all on function public._net_revenue(date, date) from public, anon;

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
      select jsonb_agg(jsonb_build_object('name', t.name, 'revenue', z.rev) order by z.rev desc)
        from (select x.technician_id, sum(x.revenue) as rev from public._net_revenue(p_from, p_to) x group by 1) z join technicians t on t.id = z.technician_id), '[]'::jsonb) end,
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

-- 2. A payout prepared by a manager or the owner is signed off automatically; reception's still needs a manager
CREATE OR REPLACE FUNCTION public.pay_out_tips(p_tech uuid, p_note text DEFAULT NULL::text)
 RETURNS tip_payouts
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_amt numeric; po tip_payouts;
begin
  if not public.is_front_desk() then raise exception 'Not allowed' using errcode = '42501'; end if;
  select coalesce(sum(amount), 0) into v_amt from booking_tips where technician_id = p_tech and status = 'owed';
  if v_amt <= 0 then raise exception 'There are no tips owed to this technician'; end if;
  insert into tip_payouts (technician_id, amount, note, signed_by, signed_at)
  values (p_tech, v_amt, nullif(trim(p_note), ''),
          case when public.current_role_name() in ('manager','owner') then auth.uid() end,
          case when public.current_role_name() in ('manager','owner') then now() end) returning * into po;
  update booking_tips set status = 'paid', paid_at = now(), paid_by = auth.uid(), payout_id = po.id
   where technician_id = p_tech and status = 'owed';
  return po;
end $function$;

-- Payouts that a manager or the owner prepared before Patch 31 are signed off now (new ones are signed automatically)
update public.tip_payouts po set signed_by = po.created_by, signed_at = now()
 where po.signed_at is null
   and exists (select 1 from public.profiles p where p.user_id = po.created_by and p.role in ('manager', 'owner'));

insert into public.patch_log (patch, name) values (31, 'Dashboard revenue as invoiced, manager payouts') on conflict (patch) do nothing;

notify pgrst, 'reload schema';
