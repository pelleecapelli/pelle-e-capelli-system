# Test server (fake data only)

The test server is a **second Supabase project** plus a **test copy of the website** at `/test/`.
Nothing on it is real: fake customers, fake staff, fake passwords. New work goes to the test server first. When it has passed, it is released to the real salon system.

## One-time setup (about 20 minutes)

### 1. Create the test project
Supabase → **New project**. Name it `pelle-test`, choose the same region as the live project, choose any database password (keep it, do not share it). Free plan is fine.

### 2. Build the database
Supabase (test project) → **SQL Editor** → New query. Run these three files from `supabase/build/`, one at a time, in order. Each should end with "Success":
1. `part1_base.sql`
2. `part2_patches_01_15.sql`
3. `part3_patches_16_on.sql`

(Re-create these three files after every new patch with `sh scripts/build-sql.sh`; Claude does this.)

### 3. Turn off sign-ups
Authentication → **Sign In / Providers** → turn **off** "Allow new users to sign up".

### 4. Create 5 fake logins
Authentication → **Users** → **Add user** → **Create new user**, tick **Auto Confirm User**. Use any simple password (they are fake, you can tell Claude these):
`manager@test.example`, `reception@test.example`, `owner@test.example`, `maya@test.example`, `lina@test.example`

Then SQL Editor → run `supabase/seed_test_accounts.sql`. It should list the 5 people with their roles.

### 5. Give Claude two public values
Project Settings → **API**: the **Project URL** and the **publishable key** (starts with `sb_publishable_`). These are public by design. **Never** send the secret / service_role key or the database password.

Claude puts them in `site/js/config.test.js` on the `staging` branch. After the next deploy the test site is at:
`https://<owner>.github.io/pelle-e-capelli-system/test/` (red "TEST SERVER" bar at the top).

## How work flows from now on
1. Claude builds on the `staging` branch → test site updates.
2. New SQL patches are run on the **test** project first.
3. You and Claude test with the fake accounts.
4. When it passes, the same SQL patch is run on the **live** project and `staging` is merged into `main` (the live site).
