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
Upload the logo in Setup → Salon (PNG with a transparent background works best, ideally a large file or the designer's original). Until then a "LOGO" placeholder shows in the header.

## 6. Dry run before opening day
With three browsers or devices (manager, reception, a technician):
1. Reception makes a booking, including one combo, one home service and one "From" service.
2. Reception marks the customer **Arrived**; the technician taps **Start**, then **Service done**.
3. Reception sets the final price of the "From" service, requests a discount (manager approves), takes a split payment, completes the job card with a card tip.
4. Check the technician's dashboard shows their revenue and commission; **Team & tips** shows the same.
5. **Close the day** — download the PDF and CSV.
6. Pay out the tip (reception) and sign it off (owner or manager).
When the dry run is finished and the test copy is working (section 7), clear the test data: download a backup, then run `Clear_test_data_before_go_live.sql` in the real project's SQL Editor (Claude gives you the file; it is deliberately not stored in the repository). It deletes all bookings, job cards, payments, tips, day closes, customers, day-offs and the audit log, restarts booking numbers at 0001, and keeps settings, services, technicians, staff logins and commission rules. Do this once, on the day before opening.

## 7. Test copy (do this during the dry run, before real customers are entered)
From opening day the live database holds real records, so new patches and screens should be tried on a separate test copy first.
1. Create a **second free Supabase project** (for example "pelle-e-capelli-test"). Run the same SQL files in the same order, then add two or three test staff logins.
2. Send Claude the test project's **URL and publishable key only**. Never send the secret / service_role key or the database password.
3. Claude sets up a second copy of the website at `/staging/` on the same GitHub address, pointing to the test project and showing a **TEST** label in the top bar so nobody enters real bookings there.
4. From then on, every new patch or screen goes to the test copy first. Check it there, then run it on the real project.
5. Keep the real project's backup routine as in section 8 (a backup before each patch).
Not needed before this point: while the live project only holds test data, it is the test server.

## 8. Every week
On the backup day the manager and owner see a banner — **Download backup** and keep the file safe (for example in a work drive).
A free Supabase project is paused after about a week without use; opening the app once a week prevents that.

## Safety rules
- The repository is public (needed for the free website host). It contains **no customer data** and only the project URL and the public key, which are designed to be public.
- Never paste the secret / service_role key or database password into the repo, a chat, or an email.
- Staff passwords are only ever known to the staff member and the manager who set them.

## Controls (Patches 13 to 23)
Run in this order in Supabase → SQL Editor, before reloading the site: `patch_13_dashboard_extra.sql`, `patch_14_audit_log.sql`, `patch_15_reassign.sql`, `patch_16_close_controls.sql`, `patch_17_reports_merge_backup.sql`, `patch_18_audit_grant.sql`, `patch_19_merge_fixes.sql`, `patch_20_extras_rules.sql`, `patch_21_propose_price.sql`, `patch_22_closed_day_guard.sql`, `patch_23_invoice_rules.sql`. Each is safe to run twice.

**Login lockout (Supabase setting, not part of the app):** Supabase dashboard → Authentication → Rate Limits (and Attack Protection / CAPTCHA where your plan offers it) to limit repeated sign-in attempts.

**Two-step sign-in:** Setup → Salon settings → Sign-in protection → tick "Require two-step sign-in". Each manager and owner then enrols an authenticator app at their next sign-in. If a phone is lost: Supabase dashboard → Authentication → Users → the user → remove the MFA factor. This is enforced by the website at sign-in; it is not a database-level rule.

**Backups:** one button (Setup → Salon settings → Backup) downloads a .json file (used to restore) and a readable Excel workbook. It is recorded in the Audit log only after the .json file is really saved. Supabase's own automatic backups depend on your plan (Pro and above keep daily backups; the free plan does not). Check Database → Backups in the dashboard.

**Who changes services (Patch 20):** before the technician starts (Confirmed or Arrived) reception or the manager uses Edit booking. After the technician presses Start, only the technician adds extras and reception or the manager confirms or rejects them (a rejection needs a reason and is shown to the technician). The manager can add an extra only with a reason, recorded in the Audit log. A service that still has to be done becomes its own booking: "Book another service" on the job card. Dry-run check: add a service at arrival, see it marked for the technician in the Start window, add an extra as the technician, reject one with a reason.

**Final price of "from" services (Patch 21):** in the Service done window the technician proposes the final price (not below the starting price, with a reason if higher). Reception sees "Proposed by ..." and presses Accept or Change price. Nothing counts toward totals or commission until reception confirms. Dry-run check: propose a higher price, accept it, then complete the card.

**Closed day guard (Patch 22):** once a day is closed, the database itself refuses to add or move a booking into that day, to complete a card while today is closed, or to request or approve a refund. To change anything, the manager reopens the day first (Close the day, then Reopen, with a reason). The same patch also locks the database functions against signed-out visitors.

**After every patch, run the security check:** Supabase → SQL Editor → paste `supabase/checks/rls_check.sql` → Run. Sections 1, 2 and 3 must return no rows. Section 4 must also be empty after Patch 22; if a function is listed, tell the developer before opening the day.

**Libraries:** the Supabase browser library is stored in the repo (`site/js/vendor/`), so the app no longer depends on an outside CDN and a changed or hacked CDN file cannot reach the salon. To update it, replace the file and its version in the file name, then change the one line in `site/index.html`.

**Checks that run on a test database (developer):** `supabase/checks/role_matrix.sql` (who may call each function; compare with `role_matrix.expected.txt`), `role_matrix_data.sql` (real-booking role checks, all PASS), `commission_tests.sql` (worked commission examples, all PASS). Run them after any change to roles or commission.

**Restore:** see `docs/RESTORE.md`. Practise it once on the test project before opening day.

**Invoice number and POS total (Patch 23):** to complete a job card, reception enters the invoice number from the POS and the invoice total. One invoice number belongs to one job card (case, spaces and dashes are ignored), and obvious junk such as `0` is refused. If the POS is down, tick "POS is not available": the card shows "Invoice missing", and the day cannot be closed until the number is added from the card (Add invoice; only the invoice number and total can change, and it is logged). A POS total that differs from the card total does not stop completion; it is listed on Close the day and needs a note before the day can close. Cards completed before Patch 23 are not checked. If live data already holds a repeated invoice number, the Patch prints a notice and skips the one-per-card index; fix the repeats and run the patch again.
**Run Patch 23 before using the new website version.** Completing a card from the new version needs it.

**Absences (Patch 24):** Roster, + Add absence records a type (Annual, Sick, Unpaid, Other) for one or more days. Run Patch 24 before using this website version. Bookings that fall on an absent technician's day are listed on the Roster (and counted on the Dashboard for reception and managers) with a Reassign button that offers only free technicians; they are flagged red on the Calendar and Job cards until fixed.

**Each technician starts and finishes their own part (Patch 25):** with two or more technicians on one job card, each presses Start and Service done for her own services (one button covers all her lines). The card becomes In Progress when the first technician starts and Service Done only when all have finished. An extra added after someone pressed Service done puts her part back to Working. Reception sees "Progress by technician" on the job card and can use "Mark X's part done" if someone forgot (recorded in the log). Technicians no longer see discount, VAT or the final total, only "Services total" and any amount waiting for reception. Run Patch 25 (after 24) before using this website version.

**Patch 26:** a service that a technician has already started cannot be moved to another technician while the job is running (an unstarted service still can). Run Patch 26 after Patch 25. The Job cards list now shows who is done and who is still working on multi-technician cards, and the technician Job summary refreshes itself every 20 seconds.

**Patch 27:** a rejected (cancelled) extra service no longer blocks completing the job card ("Confirm or reject the extra services…" appeared even after the extra was rejected). Run Patch 27 after Patch 26.

**Patch 28:** the final price of a "from" service may now be below its starting price (technician proposal and reception price box). Any change from the starting price needs a reason, and it is recorded in the job card log. Note this is outside the 10% discount rule, so watch the log. Run Patch 28 after Patch 27.

**Patch 29:** an extra service can be added only while the technician's part is still running (after she presses Service done, or once the card is Service Done, it must be a new booking with "+ Book another service", so her next customer is not affected). Applies to technicians and managers. Run Patch 29 after Patch 28.

**Database version (Patch 23):** Setup, Salon settings shows the database patch level. Managers see a red banner when the website needs a newer patch than the database has. Every future patch adds a row to `patch_log` at its end. Patches 13 to 22 are recorded as one starting-point row because their dates were not tracked.

**VAT %:** the field in Setup is locked. Press Change and confirm to unlock it (only when the government changes the rate). **Price changes above 30%:** saving a service or combo whose price moves by more than 30% asks for a second look. **Staff screen:** logins unused for 30+ days (or never signed in) are flagged; switch off a leaver's login the same day.
