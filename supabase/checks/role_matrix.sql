-- Role matrix: for every database function the website can call, who gets past the role check.
-- For a LOCAL test database only (needs the stand-in auth.uid() and test staff a1 manager, a2 reception, a3 technician, a4 owner).
-- Everything runs in a transaction that is rolled back. Run:
--   psql -At -F ' | ' -f supabase/checks/role_matrix.sql > /tmp/matrix.txt && diff /tmp/matrix.txt supabase/checks/role_matrix.expected.txt
-- Columns: function | anon | technician | reception | manager | owner.  - = refused by a role check; Y = not refused by a role check.
-- LIMIT: functions that look up the booking first answer 'Booking not found' to the empty test input, so they show Y for everyone.
-- Those are covered by role_matrix_data.sql, which uses real bookings. The matrix guards against access CHANGING; it is not proof on its own.
-- Any difference from the expected file means someone's access changed: review it before releasing.
begin;
create temp table rm (fn text, actor text, res text, msg text);
grant all on rm to public;
do $$
declare f record; a record; v_res text; v_msg text; v_state text; v_call text;
begin
  for f in
    select p.proname, p.oid, pg_get_function_identity_arguments(p.oid) as args,
           (select string_agg('null::' || format_type(t, null), ', ' order by o) from unnest(p.proargtypes::oid[]) with ordinality as x(t, o)) as nulls
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef and p.prokind = 'f' and p.prorettype <> 'trigger'::regtype and p.proname not like '\_%'
  loop
    for a in select * from (values ('anon', 'anon', ''), ('technician', 'authenticated', '00000000-0000-0000-0000-0000000000a3'),
                                    ('reception', 'authenticated', '00000000-0000-0000-0000-0000000000a2'),
                                    ('manager', 'authenticated', '00000000-0000-0000-0000-0000000000a1'),
                                    ('owner', 'authenticated', '00000000-0000-0000-0000-0000000000a4')) as t(actor, dbrole, uid) loop
      v_call := format('select public.%I(%s)', f.proname, coalesce(f.nulls, ''));
      begin
        execute format('set local role %I', a.dbrole);
        perform set_config('request.uid', a.uid, true);
        execute v_call;
        v_res := 'Y'; v_msg := '';
      exception when others then
        get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
        v_res := case when v_msg like 'permission denied for function%' or v_state = '42501'
                        or v_msg ~* 'not allowed|only (a|the) (manager|owner|technician|reception)|manager only|only manager|managers? (can|only)|owner' then '-'
                      else 'Y' end;
      end;
      reset role;
      insert into rm values (f.proname || '(' || f.args || ')', a.actor, v_res, left(v_msg, 80));
    end loop;
  end loop;
end $$;
select fn || ' | ' ||
       max(case when actor = 'anon' then res end) || ' | ' || max(case when actor = 'technician' then res end) || ' | ' ||
       max(case when actor = 'reception' then res end) || ' | ' || max(case when actor = 'manager' then res end) || ' | ' ||
       max(case when actor = 'owner' then res end)
  from rm group by fn order by fn;
rollback;
