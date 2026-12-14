#!/usr/bin/env node
// Turns a backup file (.json, from Settings > Backup) into ONE SQL file that rebuilds the data.
// No keys or passwords are used or needed: you paste the SQL file into the SQL Editor of the project to restore INTO.
//   node scripts/backup-to-restore-sql.mjs pelle-backup-2026-12-14.json > restore.sql
// Use it on a TEST project first (see docs/RESTORE.md). The target project must already have all patches applied and be empty of bookings.
import { readFileSync } from 'node:fs';
const file = process.argv[2];
if (!file) { console.error('Usage: node scripts/backup-to-restore-sql.mjs <backup.json> > restore.sql'); process.exit(1); }
const data = JSON.parse(readFileSync(file, 'utf8'));
// parents before children; profiles is left out (staff logins live in Supabase Auth and are re-created on the Staff screen)
const ORDER = ['settings', 'areas', 'technicians', 'services', 'combos', 'combo_items', 'technician_services', 'customers', 'customer_phones', 'bookings', 'booking_lines',
  'booking_events', 'booking_notes', 'booking_payments', 'booking_tips', 'booking_refunds', 'tip_payouts', 'daily_closes', 'commission_rules', 'salon_targets', 'roster_overrides', 'audit_log'];
const tables = data.tables || {};
const q = s => s.replace(/'/g, "''");
const lines = [];
lines.push(`-- Restore generated from a backup made at ${data.exported_at || 'unknown time'}. Run in the SQL Editor of the project to restore INTO.`);
if (data.skipped?.length) lines.push(`-- WARNING: these tables were not in the backup file: ${data.skipped.join(', ')}`);
lines.push('begin;');
// safety: refuse to wipe a project that holds newer work than the backup (e.g. the live system)
lines.push(`do $$ begin
  if exists (select 1 from public.bookings where created_at > '${q(data.exported_at || '1970-01-01')}'::timestamptz) or exists (select 1 from public.audit_log where at > '${q(data.exported_at || '1970-01-01')}'::timestamptz) then
    raise exception 'STOPPED: this project has newer data than the backup. Nothing was changed. Restore only into an empty or test project.';
  end if;
end $$;`);
lines.push("set local session_replication_role = replica;   -- load the rows as they were, without re-running the business rules");
// clear in reverse order so a second run gives the same result
for (const t of [...ORDER].reverse()) if (tables[t]) lines.push(`delete from public.${t};`);
for (const t of ORDER) {
  const rows = tables[t];
  if (!rows) { lines.push(`-- ${t}: not in the backup file`); continue; }
  if (!rows.length) { lines.push(`-- ${t}: 0 rows`); continue; }
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    let tag = 'bk'; const json = JSON.stringify(chunk);
    while (json.includes(`$${tag}$`)) tag += 'x';
    // generated columns (such as a customer's full name) cannot be loaded; they rebuild themselves
    lines.push(`do $do$ declare c text; begin
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into c from information_schema.columns where table_schema = 'public' and table_name = '${t}' and is_generated = 'NEVER';
  execute format('insert into public.${t} (%s) select %s from jsonb_populate_recordset(null::public.${t}, %L::jsonb)', c, c, $${tag}$${json}$${tag}$);
end $do$;`);
  }
}
// technician time blocks are not in the backup: rebuild them for bookings that are still open
lines.push(`delete from public.booking_blocks;
insert into public.booking_blocks (booking_id, technician_id, block_start, block_end, active)
select b.id, l.technician_id,
       min(l.start_at) - make_interval(mins => case when b.location = 'HS' then coalesce(b.travel_mins, 0) else 0 end),
       max(l.end_at)   + make_interval(mins => case when b.location = 'HS' then coalesce(b.travel_mins, 0) else coalesce((select buffer_minutes from public.settings where id = 1), 10) end)
  , true from public.bookings b join public.booking_lines l on l.booking_id = b.id and l.status = 'active'
 where b.status in ('Confirmed', 'Arrived', 'In Progress', 'Service Done') group by b.id, b.location, b.travel_mins, l.technician_id
on conflict do nothing;`);
lines.push('commit;');
lines.push('-- Row counts to compare with the backup file:');
lines.push('select ' + ORDER.filter(t => tables[t]).map(t => `(select count(*) from public.${t}) as ${t}`).join(', ') + ';');
console.log(lines.join('\n'));
// summary for the person running it, on screen (stderr), not in the SQL
console.error('Rows in the backup file: ' + ORDER.filter(t => tables[t]).map(t => `${t}=${tables[t].length}`).join(', '));
