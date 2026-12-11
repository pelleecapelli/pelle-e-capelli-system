# Pelle E Capelli — salon operations system

Bookings, job cards, commission and daily closing for Pelle E Capelli.
Static website (GitHub Pages) + Supabase (database, login, security).

- `site/` — the website (no build step)
- `supabase/schema.sql` — the database (Stage A); run once in Supabase → SQL Editor on an empty project
- `supabase/stage_b.sql` — Stage B (job card, discounts, payments, tips, refunds, "from" prices); run once after `schema.sql`
- `supabase/stage_c.sql` — Stage C (commission, dashboard data, tip payouts, daily close); run once after `stage_b.sql`
- `supabase/patch_01_*.sql`, `patch_02_*.sql` — small updates for projects that already ran an earlier version (already included in the files above)
- `tests/` — unit tests (`node tests/logic.test.mjs`)

**Build status:** Stage A (booking, calendar, status flow, home service, combos), Stage B (job card & payments) and Stage C (dashboard charts, commission, tips and payouts, Close the day, weekly backup prompt, side menu) done. Next: Stage D (Setup screen, staff accounts, go-live guide).
Next: C dashboards, commission, tips, daily close, backups · D staff admin, setup screens, go-live guide.

Never commit the Supabase secret/service key or the database password. The publishable key in `site/js/config.js` is public by design.
