# Pelle E Capelli — salon operations system

Bookings, job cards, commission and daily closing for Pelle E Capelli.
Static website (GitHub Pages) + Supabase (database, login, security).

- `site/` — the website (no build step)
- `supabase/schema.sql` — the database; run once in Supabase → SQL Editor on an empty project
- `tests/` — unit tests (`node tests/logic.test.mjs`)

**Build status:** Stage A (booking, calendar, status flow, home service, combos) done.
Next: B job card & payments · C dashboards, commission, tips, daily close, backups · D staff admin, setup screens, go-live guide.

Never commit the Supabase secret/service key or the database password. The publishable key in `site/js/config.js` is public by design.
