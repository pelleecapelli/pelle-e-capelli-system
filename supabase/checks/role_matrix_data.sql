-- Real-data role checks for functions that look up the booking first (see the limit in role_matrix.sql).
-- LOCAL test database only; uses the first In Progress booking and any active service. Rolled back at the end.
-- Prints one line per check: PASS or FAIL. Expected: all PASS.
begin;
create temp table res (name text, ok boolean); grant all on res to public;
do $$
declare v_b uuid; v_s uuid; v_l uuid; v_msg text; v_ok boolean;
  actors text[][] := array[['owner','00000000-0000-0000-0000-0000000000a4'],['reception','00000000-0000-0000-0000-0000000000a2'],['anon','']];
  a text[];
begin
  select id into v_b from bookings where status = 'In Progress' limit 1;
  select id into v_s from services where active limit 1;
  select id into v_l from booking_lines where booking_id = v_b and status = 'active' limit 1;
  if v_b is null then raise exception 'No In Progress test booking found'; end if;
  foreach a slice 1 in array actors loop
    -- must be refused: add_line, set_booking_status (owner is read-only; anon has nothing), add_payment, propose_price
    v_ok := false;
    begin
      execute format('set local role %s', case when a[1] = 'anon' then 'anon' else 'authenticated' end);
      perform set_config('request.uid', a[2], true);
      perform public.add_line(v_b, v_s, 1, null, 'x');
    exception when others then v_ok := true; end;
    reset role; insert into res values ('add_line refused for ' || a[1], v_ok);
    v_ok := false;
    begin
      execute format('set local role %s', case when a[1] = 'anon' then 'anon' else 'authenticated' end);
      perform set_config('request.uid', a[2], true);
      if a[1] = 'reception' then raise exception 'skip'; end if;   -- reception may change status
      perform public.set_booking_status(v_b, 'Service Done', null);
    exception when others then v_ok := true; end;
    reset role; insert into res values ('set_booking_status refused for ' || a[1] || ' (reception allowed)', v_ok);
    v_ok := false;
    begin
      execute format('set local role %s', case when a[1] = 'anon' then 'anon' else 'authenticated' end);
      perform set_config('request.uid', a[2], true);
      perform public.propose_price(v_l, 99999, 'x');
    exception when others then v_ok := true; end;
    reset role; insert into res values ('propose_price refused for ' || a[1], v_ok);
  end loop;
  -- direct table writes by staff roles must be blocked (everything goes through functions)
  foreach a slice 1 in array array[['reception','00000000-0000-0000-0000-0000000000a2'],['technician','00000000-0000-0000-0000-0000000000a3'],['owner','00000000-0000-0000-0000-0000000000a4']] loop
    v_ok := false;
    begin
      set local role authenticated; perform set_config('request.uid', a[2], true);
      update booking_lines set price = 1 where booking_id = v_b;
      get diagnostics v_msg = row_count;
      v_ok := v_msg::int = 0;           -- policy filters it out, or refused below
    exception when others then v_ok := true; end;
    reset role; insert into res values ('direct update of booking_lines blocked for ' || a[1], v_ok);
  end loop;
end $$;
select case when ok then 'PASS ' else 'FAIL ' end || name from res order by ok, name;
rollback;
