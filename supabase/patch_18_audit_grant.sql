-- Patch 18: let the app read the audit log table directly (the backup needs this). Safe to run more than once.
-- Newer Supabase projects do not grant access to new tables automatically; the row-level policy from Patch 14 still limits reading to the manager and owner.
grant select on public.audit_log to authenticated;
grant all on public.audit_log to service_role;
