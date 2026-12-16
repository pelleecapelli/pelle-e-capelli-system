-- Health check (READ ONLY). Changes nothing and shows no customer names or phone numbers.
-- Supabase, SQL Editor, paste all, Run, then copy the result table and send it to Claude.
with expected_fns(fn) as (values
  ('set_booking_status'),('front_mark_tech_done'),('technician_job_summary'),('add_line'),('confirm_line'),('reassign_line'),
  ('complete_booking'),('set_line_price'),('propose_price'),('booking_totals'),('db_patch_level'),('_recheck_done')),
checks as (
  select 1 as n, 'Patch level (expect 29)' as check_name,
         case when coalesce(max(patch),0) >= 29 then 'OK' else 'PROBLEM' end as status,
         'highest patch applied: '||coalesce(max(patch),0) as detail from patch_log
  union all select 2, 'Patches 22 to 29 not recorded as applied',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(g::text, ', ' order by g),'none')
         from generate_series(22,29) g where not exists (select 1 from patch_log p where p.patch=g)
  union all select 3, 'Key functions present',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce('missing: '||string_agg(fn, ', '),'all present')
         from expected_fns e where not exists (select 1 from pg_proc p where p.proname=e.fn and p.pronamespace='public'::regnamespace)
  union all select 4, 'Functions that signed-out visitors (anon) can run (expect 0, apart from login helpers)',
         case when count(*)=0 then 'OK' else 'CHECK' end, coalesce(string_agg(p.proname, ', '),'none')
         from pg_proc p where p.pronamespace='public'::regnamespace and p.prokind='f' and has_function_privilege('anon', p.oid, 'execute')
           and not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e')
  union all select 5, 'Tables without row level security',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(c.relname, ', '),'none')
         from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='r' and not c.relrowsecurity
  union all select 6, 'Active technicians with no working days',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(name, ', '),'none')
         from technicians where active and coalesce(array_length(working_days,1),0)=0
  union all select 7, 'Active technicians with no services ticked',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(name, ', '),'none')
         from technicians t where active and not exists (select 1 from technician_services s where s.technician_id=t.id)
  union all select 8, 'Inactive technicians that still have future bookings',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(distinct t.name, ', '),'none')
         from booking_lines l join technicians t on t.id=l.technician_id join bookings b on b.id=l.booking_id
         where not t.active and l.status='active' and b.start_at>now() and b.status in ('Confirmed','Arrived')
  union all select 9, 'Booked services for a technician who is off or absent that day (future)',
         case when count(*)=0 then 'OK' else 'CHECK' end, coalesce(string_agg(b.ref, ', '),'none')
         from booking_lines l join bookings b on b.id=l.booking_id join technicians t on t.id=l.technician_id
         where l.status='active' and b.start_at>now() and b.status in ('Confirmed','Arrived')
           and coalesce((select o.working from roster_overrides o where o.technician_id=t.id and o.work_date=(b.start_at at time zone 'Asia/Dubai')::date limit 1),
                        extract(dow from (b.start_at at time zone 'Asia/Dubai'))::int = any(t.working_days)) = false
  union all select 10, 'Job cards stuck open from earlier days (Arrived, In Progress or Service Done)',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(ref||' ('||status||')', ', '),'none')
         from bookings where status in ('Arrived','In Progress','Service Done') and start_at < now() - interval '1 day'
  union all select 11, 'Confirmed bookings in the past never arrived / marked no-show',
         case when count(*)=0 then 'OK' else 'CHECK' end, count(*)::text||' booking(s)'||coalesce(': '||string_agg(ref, ', '),'')
         from bookings where status='Confirmed' and start_at < now() - interval '1 day'
  union all select 12, 'Service Done or Completed cards where an active service was never marked done',
         case when count(*)=0 then 'OK' else 'CHECK' end, coalesce(string_agg(distinct b.ref, ', '),'none')
         from bookings b join booking_lines l on l.booking_id=b.id
         where b.status in ('Service Done','Completed') and l.status='active' and l.tech_done_at is null and b.created_at > (select min(applied_at) from patch_log where patch=25)
  union all select 13, 'In Progress cards where every technician is already done (should be Service Done)',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(b.ref, ', '),'none')
         from bookings b where b.status='In Progress'
           and exists (select 1 from booking_lines l where l.booking_id=b.id and l.status='active')
           and not exists (select 1 from booking_lines l where l.booking_id=b.id and l.status='active' and l.tech_done_at is null)
  union all select 14, 'Completed cards with an unconfirmed extra or unconfirmed "from" price',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(string_agg(distinct b.ref, ', '),'none')
         from bookings b join booking_lines l on l.booking_id=b.id
         where b.status='Completed' and l.status='active' and (not l.confirmed or (l.price_type='from' and not l.price_confirmed))
  union all select 15, 'Completed cards without an invoice number',
         case when count(*)=0 then 'OK' else 'CHECK' end, coalesce(string_agg(ref, ', '),'none')
         from bookings where status='Completed' and coalesce(trim(external_invoice_no),'')='' and not coalesce(invoice_pending,false)
  union all select 16, 'Completed cards whose payments do not match the total (difference over 0.05)',
         case when count(*)=0 then 'OK' else 'CHECK' end, coalesce(string_agg(b.ref, ', '),'none')
         from bookings b where b.status='Completed'
           and abs(coalesce((select sum(amount) from booking_payments p where p.booking_id=b.id),0) - coalesce((select total from booking_totals(b.id)),0) - coalesce(b.refunded_amount,0)) > 0.05
  union all select 17, 'Duplicate customer phone numbers',
         case when count(*)=0 then 'OK' else 'CHECK' end, count(*)::text||' number(s) used more than once'
         from (select phone_norm from customers group by phone_norm having count(*)>1) d
  union all select 18, 'Staff profiles: active technician accounts not linked to a technician',
         case when count(*)=0 then 'OK' else 'PROBLEM' end, coalesce(count(*)::text||' account(s)','none')
         from profiles where role='technician' and active and technician_id is null
  union all select 19, 'Settings: opening hours, slot length, VAT',
         case when open_time is not null and close_time is not null and slot_minutes>0 and vat_rate is not null then 'OK' else 'PROBLEM' end,
         'open '||coalesce(open_time::text,'?')||', close '||coalesce(close_time::text,'?')||', slot '||coalesce(slot_minutes::text,'?')||' min, buffer '||coalesce(buffer_minutes::text,'?')||' min, VAT '||coalesce(vat_rate::text,'?')||', MFA required '||coalesce(require_mfa::text,'?')
         from (select * from settings limit 1) settings
)
select n as "#", check_name as "Check", status as "Result", detail as "Details" from checks order by n;
