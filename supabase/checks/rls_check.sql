-- Security check: run after every patch (Supabase -> SQL Editor -> paste -> Run). Read-only.
-- Every section should return NO ROWS, except section 4, which is a list to read.

-- 1. Tables without row security (must be empty)
select 'NO ROW SECURITY' as problem, c.relname as item
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
 order by 2;

-- 2. Tables with row security but no policy (nobody can read them from the website; usually a mistake)
select 'NO POLICY' as problem, c.relname as item
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity
   and not exists (select 1 from pg_policy p where p.polrelid = c.oid)
 order by 2;

-- 3. Tables or views a signed-out visitor (anon) could touch (must be empty)
select 'ANON HAS ACCESS' as problem, table_name || ' (' || privilege_type || ')' as item
  from information_schema.role_table_grants
 where table_schema = 'public' and grantee in ('anon', 'PUBLIC')
 order by 2;

-- 4. Functions that run with full rights (security definer) and can be called by a signed-out visitor.
--    Each one must check the caller's role inside. Compare with checks/role_matrix.expected.txt.
select 'DEFINER CALLABLE BY ANON' as note, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as item
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.prosecdef and p.prorettype <> 'trigger'::regtype
   and exists (select 1 from information_schema.routine_privileges r
                where r.specific_schema = 'public' and r.routine_name = p.proname and r.grantee in ('anon', 'PUBLIC') and r.privilege_type = 'EXECUTE')
 order by 2;
