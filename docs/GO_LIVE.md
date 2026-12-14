# Pelle E Capelli — go-live guide

Follow these in order. Each step says what you should see when it worked.

## 1. Database (once)
Supabase → **SQL Editor** → New query. Run these files from the `supabase` folder, one at a time, in this order:
1. `schema.sql`
2. `stage_b.sql`
3. `stage_c.sql`

Each should end with "Success". They are safe to run again if you are unsure. (Projects created before a patch only need the matching `patch_0x` file.)

## 2. Staff accounts (once)
Staff are created from the **Staff** screen, which uses a small server function so that the powerful project key never reaches the website.

1. Supabase → **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Name it exactly `staff-admin`.
3. Paste everything from `supabase/functions/staff-admin/index.ts` and click **Deploy**. Leave "Verify JWT" as it is (if sign-in errors persist, switch it off in the function settings — the code checks the sign-in itself).
4. Reload the app → **Staff**. You should see your own login listed and a **+ New login** button.

Nobody (including Claude) needs to see your Supabase **secret / service_role key** or the **database password**. The function reads the key from Supabase itself.

## 3. Your real data (Setup screen)
Sign in as the manager and go through **Setup**:
- **Salon** – opening hours, booking step, buffer between clients, VAT, maximum discount, reasons, backup day, closed days.
- **Services** – code, name, category, minutes, salon (IS) price, home (HS) price (blank = not offered at home), price type (**From** for services with a starting price), and who can perform it.
- **Combos** – code, price, and the services inside.
- **Technicians** – working days, home service, daily quota, commission rate (with an "applies from" date), skills.
- **Targets** – the salon daily target and the reception share.
- **Home areas** – travel minutes each way.

Delete or deactivate the sample services and staff you do not use (switch them to inactive).

## 4. Logins
**Staff → + New login** for each person: receptionists, technicians (link each to their technician), the owner. Use **Generate** for a password and hand it over in person; they can sign in straight away. Use **Password** later to reset one. Turn off **Can sign in** when someone leaves.
Self sign-up must stay **off** (Authentication → Sign In / Providers → "Allow new users to sign up").

## 5. Logo
Put your logo file (PNG or SVG, transparent background) in `site/assets/`, then set `LOGO_URL: 'assets/logo.png'` in `site/js/config.js`. Until then a "LOGO" placeholder shows in the header.

## 6. Dry run before opening day
With three browsers or devices (manager, reception, a technician):
1. Reception makes a booking, including one combo, one home service and one "From" service.
2. Reception marks the customer **Arrived**; the technician taps **Start**, then **Service done**.
3. Reception sets the final price of the "From" service, requests a discount (manager approves), takes a split payment, completes the job card with a card tip.
4. Check the technician's dashboard shows their revenue and commission; **Team & tips** shows the same.
5. **Close the day** — download the PDF and CSV.
6. Pay out the tip (reception) and sign it off (owner or manager).
Delete the test bookings afterwards (or leave them out of the first real day by closing a test day).

## 7. Every week
On the backup day the manager and owner see a banner — **Download backup** and keep the file safe (for example in a work drive).
A free Supabase project is paused after about a week without use; opening the app once a week prevents that.

## Safety rules
- The repository is public (needed for the free website host). It contains **no customer data** and only the project URL and the public key, which are designed to be public.
- Never paste the secret / service_role key or database password into the repo, a chat, or an email.
- Staff passwords are only ever known to the staff member and the manager who set them.

## Controls (Patches 14 to 17)
Run in this order in Supabase → SQL Editor, before reloading the site: `patch_14_audit_log.sql`, `patch_15_reassign.sql`, `patch_16_close_controls.sql`, `patch_17_reports_merge_backup.sql`. Each is safe to run twice.

**Login lockout (Supabase setting, not part of the app):** Supabase dashboard → Authentication → Rate Limits (and Attack Protection / CAPTCHA where your plan offers it) to limit repeated sign-in attempts.

**Two-step sign-in:** Setup → Salon settings → Sign-in protection → tick "Require two-step sign-in". Each manager and owner then enrols an authenticator app at their next sign-in. If a phone is lost: Supabase dashboard → Authentication → Users → the user → remove the MFA factor. This is enforced by the website at sign-in; it is not a database-level rule.

**Backups:** the app downloads a file (Setup → Salon settings → Backup). Supabase's own automatic backups depend on your plan (Pro and above keep daily backups; the free plan does not). Check Database → Backups in the dashboard.
