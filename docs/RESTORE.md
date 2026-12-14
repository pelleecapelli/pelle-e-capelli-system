# Restoring from a backup

Use this when the real project is lost or damaged, and to **practise once on the test project before opening day**. No key or password is needed.

## What a backup holds
Everything in the weekly backup .json file (Setup, Salon settings, Backup): settings, areas, technicians, services, combos, customers, bookings, job lines, payments, tips, refunds, daily closes, commission rules, targets, roster changes and the audit log.
**Not in it:** staff logins and passwords (kept by Supabase Auth). After a restore, create the logins again on the Staff screen and hand the new passwords over in person. Time blocks for open bookings are rebuilt automatically.

## Steps
1. Create a new empty Supabase project (or use the test project). Run all the SQL files from section 1 of `GO_LIVE.md` and every patch, in order, then `checks/rls_check.sql`.
2. On a computer with Node.js, in the repo folder: `node scripts/backup-to-restore-sql.mjs pelle-backup-DATE.json > restore.sql`. The screen lists how many rows each table has in the backup.
3. Supabase, SQL Editor, paste the contents of `restore.sql`, Run. (A very large file can be pasted in parts only if you are comfortable splitting between the `do $do$` blocks; for a salon this is normally one paste.)
4. The last result line shows row counts. They must equal the counts from step 2.
5. Point the website at the new project (`site/js/config.js`: project URL and publishable key), recreate staff logins, sign in and check: Customers list, today's bookings, Close the day totals for a past day.

## Safety
The restore file stops with "STOPPED: this project has newer data than the backup" if the project already holds newer bookings or audit entries, so it cannot wipe a live system by accident. Run it only on an empty or test project.
It clears the data tables first, so running it twice gives the same result.

## Tested
On a local copy: a backup of 3 bookings, 7 job lines and 3 customers was restored into an emptied copy, row counts matched, and the data was identical table by table (numbers compare equal; money values may lose a trailing zero inside the closing snapshot). Not yet tried on a real Supabase project, so do the practice run.
