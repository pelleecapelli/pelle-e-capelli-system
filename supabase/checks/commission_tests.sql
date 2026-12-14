-- Commission worked examples. LOCAL test database only. Replaces _tech_revenue with fixed figures inside a transaction, then rolls back.
-- Prints PASS/FAIL per example. Expected: all PASS.
begin;
create temp table res (name text, ok boolean); grant all on res to public;
delete from commission_rules;
create or replace function public._tech_revenue(p_from date, p_to date) returns table(day date, technician_id uuid, revenue numeric, jobs integer)
language sql stable as $$
  select d, t.id, v, 1 from (values
    ('2026-03-01'::date, 'Maya',   499.00::numeric),   -- just under a 500 quota
    ('2026-03-02'::date, 'Maya',   500.00),            -- exactly the quota
    ('2026-03-03'::date, 'Maya',   800.00),            -- well over
    ('2026-03-03'::date, 'Rosa',   800.00),            -- same day, other technician (own rule)
    ('2026-04-01'::date, 'Maya',   800.00),            -- after the rate change
    ('2026-03-04'::date, 'Lina',   100.00),            -- no own rule: salon default, quota 0
    ('2026-03-05'::date, 'Lina',   0.00)               -- no revenue, no commission
  ) x(d, n, v) join technicians t on t.name = x.n $$;
-- rules: salon default (all technicians) quota 0 rate 10%; Maya 500 quota 20% from March, 25% from April; Rosa none (uses default)
insert into commission_rules (technician_id, effective_from, daily_quota, rate) values
  (null, '2026-01-01', 0, 0.10),
  ((select id from technicians where name = 'Maya'), '2026-03-01', 500, 0.20),
  ((select id from technicians where name = 'Maya'), '2026-04-01', 500, 0.25);
set local request.uid = '00000000-0000-0000-0000-0000000000a1';
create temp table out as select * from public.commission_days('2026-03-01', '2026-04-30');
insert into res select 'Maya 499 under quota -> 0', commission = 0 and not quota_met from out where name = 'Maya' and day = '2026-03-01';
insert into res select 'Maya 500 exactly the quota -> 20% of the full 500 = 100.00', commission = 100.00 and quota_met from out where name = 'Maya' and day = '2026-03-02';
insert into res select 'Maya 800 over quota -> 20% of the FULL 800 = 160.00', commission = 160.00 from out where name = 'Maya' and day = '2026-03-03';
insert into res select 'Rosa 800 uses the salon default (quota 0, 10%) = 80.00', commission = 80.00 and quota = 0 from out where name = 'Rosa' and day = '2026-03-03';
insert into res select 'Maya 800 in April uses the new 25% rate = 200.00', commission = 200.00 from out where name = 'Maya' and day = '2026-04-01';
insert into res select 'Lina 100 with no own rule = 10.00', commission = 10.00 from out where name = 'Lina' and day = '2026-03-04';
insert into res select 'A day with no revenue has no commission row or zero', coalesce((select commission from out where name = 'Lina' and day = '2026-03-05'), 0) = 0;
insert into res select 'A rule that starts later does not change earlier days (Maya March still 20%)', rate = 0.20 from out where name = 'Maya' and day = '2026-03-03';
select case when ok then 'PASS ' else 'FAIL ' end || name from res order by ok, name;
rollback;
