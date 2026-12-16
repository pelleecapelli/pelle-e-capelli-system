import { CONFIG } from './config.js?v=202612161837';
import { dayRange, phoneKey, dateKey, weekdayOf, addDays, todayKey } from './logic.js?v=202612161837';

export const sb = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
});

// Shared app state: who is logged in + reference data loaded once after login
export const state = {
  user: null, profile: null,
  settings: null, technicians: [], services: [], combos: [], comboItems: [], areas: [], overrides: [],
  techServices: new Map(),   // technician id -> Set(service id)
  prefill: null,             // set by the calendar to pre-fill the booking form
};

const ok = ({ data, error }) => {
  if (error) {
    // plain-words message for the double-booking guard (the raw database text means nothing to staff)
    if (/no_double_booking/.test(error.message || '')) error.message = 'That technician is already booked at that time (a 10 minute gap is kept between customers). Choose another time or technician.';
    throw error;
  }
  return data;
};

export const isFrontDesk = () => ['reception', 'manager'].includes(state.profile?.role);
export const techName = id => state.technicians.find(t => t.id === id)?.name || '—';
export const salonName = () => state.settings?.salon_name || CONFIG.SALON_NAME;
// the logo uploaded in Setup → Salon settings (stored with the settings); falls back to the file named in config.js
export const logoUrl = () => state.settings?.logo || CONFIG.LOGO_URL || '';
export function applyLogo() {
  const box = document.querySelector('.logo'); if (!box) return;
  const u = logoUrl(); box.textContent = '';
  if (u) { const i = document.createElement('img'); i.src = u; i.alt = `${salonName()} logo`; box.append(i); }
  else { const s = document.createElement('span'); s.className = 'logo-ph'; s.title = 'Logo placeholder'; s.textContent = 'LOGO'; box.append(s); }
}

// ---- auth -----------------------------------------------------------------
export async function signIn(email, password) {
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw error;
  state.user = data.user;
}
// Manager only (the menu only offers it to them): check the current password, then set a new one
export async function changeOwnPassword(current, next) {
  const email = state.user?.email;
  const chk = await sb.auth.signInWithPassword({ email, password: current });
  if (chk.error) throw new Error('The current password is not right');
  const { error } = await sb.auth.updateUser({ password: next });
  if (error) throw new Error(error.message);
}
export async function signOut() { await sb.auth.signOut(); state.user = null; state.profile = null; }
export async function getSessionUser() {
  const { data } = await sb.auth.getSession();
  state.user = data.session?.user || null;
  return state.user;
}
export async function loadProfile() {
  state.profile = ok(await sb.from('profiles').select('*').eq('user_id', state.user.id).maybeSingle());
  return state.profile;
}

// ---- reference data -------------------------------------------------------
export async function loadReference() {
  const [s, t, sv, ts, cb, ci, ar, ro] = await Promise.all([
    sb.from('settings').select('*').eq('id', 1).single(),
    sb.from('technicians').select('*').order('name'),
    sb.from('services').select('*').order('category').order('name'),
    sb.from('technician_services').select('technician_id,service_id'),
    sb.from('combos').select('*').order('name'),
    sb.from('combo_items').select('combo_id,service_id,position'),
    sb.from('areas').select('*').order('name'),
    sb.from('roster_overrides').select('*').gte('work_date', dateKey(new Date(Date.now() - 86400000))),
  ]);
  state.settings = ok(s);
  state.technicians = ok(t);
  state.services = ok(sv);
  state.combos = ok(cb);
  state.comboItems = ok(ci);
  state.areas = ok(ar);
  state.overrides = ok(ro);
  state.techServices = new Map();
  for (const r of ok(ts)) {
    if (!state.techServices.has(r.technician_id)) state.techServices.set(r.technician_id, new Set());
    state.techServices.get(r.technician_id).add(r.service_id);
  }
}
// Does this technician work on this date? Day override beats the weekly pattern.
export function worksOn(techId, dateStr) {
  const ov = (state.overrides || []).find(o => o.technician_id === techId && o.work_date === dateStr);
  if (ov) return ov.working;
  const t = state.technicians.find(x => x.id === techId);
  return !!t && t.active && (t.working_days || []).includes(weekdayOf(dateStr));
}
export const comboParts = combo => state.comboItems.filter(i => i.combo_id === combo.id)
  .sort((a, b) => a.position - b.position).map(i => state.services.find(s => s.id === i.service_id)).filter(Boolean);

// ---- bookings -------------------------------------------------------------
const BOOKING_SELECT = '*, booking_lines(*), customers(phone,email)';

export async function fetchBookings({ from, to, technicianId } = {}) {
  const q = sb.from('bookings').select(BOOKING_SELECT).gte('start_at', from).lt('start_at', to).order('start_at');
  const rows = ok(await q);
  // only bookings where this technician still has a live (not cancelled / moved away) service
  return technicianId ? rows.filter(b => (b.booking_lines || []).some(l => l.technician_id === technicianId && l.status !== 'cancelled')) : rows;
}
export async function fetchBooking(id) {
  return ok(await sb.from('bookings').select(BOOKING_SELECT).eq('id', id).single());
}
export async function searchBookings(term) {
  const t = term.replace(/[%,()*]/g, ' ').trim();
  const digits = t.replace(/\D/g, '');
  let ids = [];
  if (digits.length >= 3) { // mobile number: find the customers first (staff only), then their bookings
    try { ids = ok(await sb.from('customers').select('id').ilike('phone_norm', `%${phoneKey(digits)}%`).limit(50)).map(c => c.id); } catch { ids = []; }
    try { const a = await sb.from('customer_phones').select('customer_id').ilike('phone_norm', `%${phoneKey(digits)}%`).limit(50); ids = [...new Set([...ids, ...(a.data || []).map(x => x.customer_id)])]; } catch { /* patch not applied yet */ }
  }
  const conds = [`ref.ilike.%${t}%`, `customer_name.ilike.%${t}%`];
  if (ids.length) conds.push(`customer_id.in.(${ids.join(',')})`);
  return ok(await sb.from('bookings').select(BOOKING_SELECT).or(conds.join(',')).order('start_at', { ascending: false }).limit(40));
}
export async function fetchCustomerBookings(customerId) {
  return ok(await sb.from('bookings').select('*, booking_lines(*)').eq('customer_id', customerId)
    .order('start_at', { ascending: false }).limit(100));
}
// Technician time already blocked around a day (ms ranges), used to plan free slots
export async function fetchDayBlocks(date, excludeBookingId = null) {
  const [from, to] = dayRange(date);
  const pad = 6 * 3600000;
  const rows = ok(await sb.from('booking_blocks').select('booking_id,technician_id,block_start,block_end')
    .eq('active', true).gte('block_end', new Date(new Date(from).getTime() - pad).toISOString()).lt('block_start', new Date(new Date(to).getTime() + pad).toISOString()));
  return rows.filter(r => r.booking_id !== excludeBookingId)
    .map(r => ({ technician_id: r.technician_id, s: new Date(r.block_start).getTime(), e: new Date(r.block_end).getTime() }));
}

const itemsPayload = plan => {
  const out = []; const seen = new Set();
  for (const l of plan) {
    if (seen.has(l.item)) continue; seen.add(l.item);
    if (l.item.type === 'service') out.push({ type: 'service', service_id: l.service.id, qty: l.qty, technician_id: l.techId });
    else out.push({ type: 'combo', combo_id: l.item.combo.id, timing: l.item.timing,
      technicians: Object.fromEntries(plan.filter(x => x.item === l.item).map(x => [x.service.id, x.techId])) });
  }
  return out;
};
export async function createBooking(f) {
  return ok(await sb.rpc('create_booking', {
    p_first: f.first, p_last: f.last || null, p_phone: f.phone, p_email: f.email || null, p_notes: f.notes || null,
    p_start: new Date(f.start).toISOString(), p_location: f.loc, p_area: f.loc === 'HS' ? f.areaId : null,
    p_building: f.building || null, p_unit: f.unit || null, p_contact: f.contact || null, p_items: itemsPayload(f.plan),
  }));
}
export async function editBooking(id, f) {
  return ok(await sb.rpc('edit_booking', {
    p_id: id, p_start: new Date(f.start).toISOString(), p_location: f.loc, p_area: f.loc === 'HS' ? f.areaId : null,
    p_building: f.building || null, p_unit: f.unit || null, p_contact: f.contact || null, p_notes: f.notes || null,
    p_items: itemsPayload(f.plan),
  }));
}
export async function frontMarkTechDone(booking, tech, reason = null) {
  return ok(await sb.rpc('front_mark_tech_done', { p_booking: booking, p_tech: tech, p_reason: reason }));
}
export async function setStatus(id, status, reason = null) {
  return ok(await sb.rpc('set_booking_status', { p_id: id, p_status: status, p_reason: reason }));
}

// ---- customers ------------------------------------------------------------
export async function findCustomerByPhone(phone) {
  const key = phoneKey(phone);
  if (key.length < 7) return null;
  let c = ok(await sb.from('customers').select('*').eq('phone_norm', key).maybeSingle()), viaOld = null;
  if (!c) {   // a number that was merged into another customer (Patch 19)
    try {
      const a = await sb.from('customer_phones').select('customer_id, phone').eq('phone_norm', key).maybeSingle();
      if (a.data) { c = ok(await sb.from('customers').select('*').eq('id', a.data.customer_id).maybeSingle()); viaOld = a.data.phone; }
    } catch { /* patch not applied yet */ }
  }
  if (!c) return null;
  const stats = ok(await sb.from('customer_stats').select('*').eq('customer_id', c.id).maybeSingle());
  return { ...c, stats, viaOld };
}
// Supabase returns at most 1000 rows per request (whatever .limit() says), so a long table is read page by page.
// `order` must name columns that make every row unique, or rows can repeat or go missing between pages.
export async function pageAll(table, order, columns = '*') {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(columns); for (const c of order) q = q.order(c);
    const { data, error } = await q.range(from, from + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}
export async function listCustomers() {
  const [cs, st] = await Promise.all([pageAll('customers', ['name', 'id']), pageAll('customer_stats', ['customer_id'])]);
  const stats = new Map(st.map(s => [s.customer_id, s]));
  const alts = new Map();   // other numbers of a customer (Patch 19); none if the patch is not applied yet
  try { for (const x of await pageAll('customer_phones', ['phone_norm'], 'customer_id, phone, phone_norm')) alts.set(x.customer_id, [...(alts.get(x.customer_id) || []), x]); } catch { /* Patch 19 not applied yet */ }
  return cs.map(c => ({ ...c, stats: stats.get(c.id) || {}, alts: alts.get(c.id) || [] }));
}
export async function updateCustomer(id, patch) {
  return ok(await sb.from('customers').update(patch).eq('id', id).select().single());
}

// ---- setup (manager) ------------------------------------------------------
export async function saveSettings(patch) { ok(await sb.from('settings').update(patch).eq('id', 1)); }
export async function deleteService(id) { ok(await sb.from('services').delete().eq('id', id)); }
export async function setServiceActive(id, active) { ok(await sb.from('services').update({ active }).eq('id', id)); }
export async function saveService(row) { return ok(await sb.from('services').upsert(row).select().single()); }
// Removes a technician who has no history. With bookings or a login linked the database refuses (code 23503).
// Links a technician login (profile) to its technician record, so the person sees their own day
export async function linkTechnicianLogin(userId, techId) { ok(await sb.from('profiles').update({ technician_id: techId }).eq('user_id', userId)); }
export async function deleteTechnician(id) { ok(await sb.from('technicians').delete().eq('id', id)); state.technicians = state.technicians.filter(t => t.id !== id); }
export async function setTechnicianActive(id, active) { ok(await sb.from('technicians').update({ active }).eq('id', id)); }
export async function saveTechnician(row) { return ok(await sb.from('technicians').upsert(row).select().single()); }
export async function setTechServices(techId, serviceIds) {
  ok(await sb.rpc('set_technician_services', { p_tech: techId, p_services: serviceIds }));
}

// ---- job card (Stage B) ---------------------------------------------------
const JOB_SELECT = '*, booking_lines(*), customers(phone,email), booking_payments(*), booking_tips(*), booking_refunds(*), invoices(*)';
export async function fetchJobCard(id) { return ok(await sb.from('bookings').select(JOB_SELECT).eq('id', id).single()); }
const rpc = async (name, args) => ok(await sb.rpc(name, args));
export async function customerFlagForBooking(id) { try { const r = await rpc('booking_customer_flag', { p_booking: id }); return (Array.isArray(r) ? r[0] : r) || null; } catch { return null; } }
// Read-only job card summary for the technician working on the booking (services, prices, total)
export async function technicianJobSummary(id) { return rpc('technician_job_summary', { p_booking: id }); }
// Notes from technicians to reception
export const addBookingNote = (bookingId, body) => rpc('add_booking_note', { p_booking: bookingId, p_body: body });
export const fetchBookingNotes = bookingId => rpc('booking_notes_for', { p_booking: bookingId });
export const resolveBookingNote = id => rpc('resolve_booking_note', { p_note: id });
export async function openNoteBookingIds() { try { return new Set(ok(await sb.from('booking_notes').select('booking_id').is('resolved_at', null)).map(r => r.booking_id)); } catch { return new Set(); } }
export const addLine = (bookingId, serviceId, qty = 1, techId = null, reason = null) => rpc('add_line', { p_booking: bookingId, p_service: serviceId, p_qty: qty, p_tech: techId, p_reason: reason });
export const confirmLine = (id, accept = true, reason = null) => rpc('confirm_line', { p_line: id, p_accept: accept, p_reason: reason });
export const proposePrice = (id, price, reason) => rpc('propose_price', { p_line: id, p_price: price, p_reason: reason || null });
export const setLinePrice = (id, price, reason) => rpc('set_line_price', { p_line: id, p_price: price, p_reason: reason || null });
export const cancelLine = (id, reason, whole = false) => rpc('cancel_line', { p_line: id, p_reason: reason, p_whole: whole });
export const requestDiscount = (id, pct, reason, note = null) => rpc('request_discount', { p_booking: id, p_pct: pct, p_reason: reason, p_note: note });
export const decideDiscount = (id, approve, note = null) => rpc('decide_discount', { p_booking: id, p_approve: approve, p_note: note });
export const addPayment = (id, method, amount, reference = null) => rpc('add_payment', { p_booking: id, p_method: method, p_amount: amount, p_reference: reference });
export const removePayment = id => rpc('remove_payment', { p_payment: id });
export const completeBooking = (id, tips = [], billTo = {}) => rpc('complete_booking', { p_booking: id, p_tips: tips, p_bill_to_name: billTo.name || null, p_bill_to_company: billTo.company || null, p_bill_to_trn: billTo.trn || null });
export const addInvoice = (id, invoiceNo, posTotal) => rpc('add_invoice', { p_booking: id, p_invoice_no: invoiceNo, p_pos_total: posTotal });
export const dayInvoiceIssues = day => rpc('day_invoice_issues', { p_day: day });
// the website needs the database to be at this patch (see Setup, Database version)
export const REQUIRED_PATCH = 38;
export async function dbPatchLevel() { try { return Number(await rpc('db_patch_level')) || 0; } catch { return 0; } }
export async function fetchPatchLog() { return ok(await sb.from('patch_log').select('*').order('patch', { ascending: false })); }
export const reopenBooking = (id, reason) => rpc('reopen_booking', { p_booking: id, p_reason: reason });
export const requestRefund = (id, amount, method, reason, reverseTip = false) => rpc('request_refund', { p_booking: id, p_amount: amount, p_method: method, p_reason: reason, p_reverse_tip: reverseTip });
export const decideRefund = (id, approve, note = null) => rpc('decide_refund', { p_refund: id, p_approve: approve, p_note: note });
export async function fetchApprovals() {
  const [d, r] = await Promise.all([
    sb.from('bookings').select('id,ref,customer_name,start_at,discount_pct,discount_amount,discount_reason').eq('discount_status', 'pending').order('start_at'),
    sb.from('booking_refunds').select('id,booking_id,amount,reason,requested_at,bookings(ref,customer_name)').eq('status', 'requested').order('requested_at'),
  ]);
  return { discounts: ok(d), refunds: ok(r) };
}

// ---- Stage C: dashboards, commission, tips, daily close --------------------
export const dashboardData = (from, to) => rpc('dashboard_data', { p_from: from, p_to: to });
export const dashboardHourly = day => rpc("dashboard_hourly", { p_day: day });
export const dashboardExtra = (from, to) => rpc("dashboard_extra", { p_from: from, p_to: to });
export const commissionDays = (from, to) => rpc('commission_days', { p_from: from, p_to: to });
export const receptionBonusDays = (from, to) => rpc('reception_bonus_days', { p_from: from, p_to: to });
export const reportData = (from, to) => rpc('report_data', { p_from: from, p_to: to });
export const daySummary = day => rpc('day_summary', { p_day: day });
export const closeDay = (day, note = null, counted = null, cashReason = null) => rpc('close_day', { p_day: day, p_note: note, p_counted: counted, p_cash_reason: cashReason });
export const reopenDay = (day, reason) => rpc('reopen_day', { p_day: day, p_reason: reason });
export const payOutTips = (techId, note = null) => rpc('pay_out_tips', { p_tech: techId, p_note: note });
export const signoffPayout = id => rpc('signoff_payout', { p_id: id });
export async function fetchSalonTarget() {
  const { data } = await sb.from('salon_targets').select('*').lte('effective_from', new Date().toISOString().slice(0, 10)).order('effective_from', { ascending: false }).limit(1);
  return data?.[0] || null;
}
export async function fetchTipsOwed() { return ok(await sb.from('booking_tips').select('technician_id, amount, status, method, created_at')); }
export async function fetchPayouts(limit = 30) { return ok(await sb.from('tip_payouts').select('*').order('created_at', { ascending: false }).limit(limit)); }
export async function fetchClose(day) { const { data } = await sb.from('daily_closes').select('*').eq('day', day).maybeSingle(); return data; }

// Weekly backup: everything the salon would need to rebuild its records.
// Supabase returns at most 1000 rows per request, so each table is read page by page.
const BACKUP_TABLES = [['settings', ['id']], ['areas', ['id']], ['technicians', ['id']], ['services', ['id']], ['combos', ['id']], ['combo_items', ['combo_id', 'service_id']],
  ['technician_services', ['technician_id', 'service_id']], ['customers', ['id']], ['bookings', ['id']], ['booking_lines', ['id']], ['booking_events', ['id']], ['booking_notes', ['id']],
  ['booking_payments', ['id']], ['booking_tips', ['id']], ['booking_refunds', ['id']], ['tip_payouts', ['id']], ['daily_closes', ['day']], ['commission_rules', ['id']],
  ['salon_targets', ['id']], ['roster_overrides', ['id']], ['customer_phones', ['phone_norm']], ['profiles', ['user_id']], ['audit_log', ['id']]];
export async function exportBackup() {
  const out = { exported_at: new Date().toISOString(), tables: {}, skipped: [] };
  for (const [t, order] of BACKUP_TABLES) {
    try { out.tables[t] = await pageAll(t, order); } catch { out.skipped.push(t); }
  }
  return out;
}

// ---- Stage D: setup ---------------------------------------------------------
export async function saveArea(row) { return ok(await sb.from('areas').upsert(row).select().single()); }
export async function saveCombo(row, serviceIds) {
  const c = ok(await sb.from('combos').upsert(row).select().single());
  ok(await sb.from('combo_items').delete().eq('combo_id', c.id));
  if (serviceIds.length) ok(await sb.from('combo_items').insert(serviceIds.map((service_id, i) => ({ combo_id: c.id, service_id, position: i + 1 }))));
  return c;
}
export async function fetchCommissionRules() { return ok(await sb.from('commission_rules').select('*').order('effective_from', { ascending: false })); }
export async function addCommissionRule(row) { return ok(await sb.from('commission_rules').insert(row)); }
export async function fetchSalonTargets() { return ok(await sb.from('salon_targets').select('*').order('effective_from', { ascending: false })); }
export async function addSalonTarget(row) { return ok(await sb.from('salon_targets').insert(row)); }
export async function fetchStaff() { return ok(await sb.from('profiles').select('*').order('full_name')); }
export async function staffAdmin(action, payload = {}) {
  // send the signed-in user's token explicitly (the publishable key is not a user token)
  const { data: sess } = await sb.auth.getSession();
  const token = sess?.session?.access_token;
  if (!token) throw new Error('Please sign out and sign in again');
  const { data, error } = await sb.functions.invoke('staff-admin', { body: { action, ...payload }, headers: { Authorization: `Bearer ${token}` } });
  if (error) {
    let msg = error.message;
    try { const j = await error.context?.json?.(); if (j?.error) msg = j.error; } catch { /* keep generic */ }
    throw new Error(msg || 'The staff service is not available');
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// ---- roster (day-by-day overrides of the weekly pattern) -------------------
export async function fetchOverrides(from, to) {
  return ok(await sb.from('roster_overrides').select('*').gte('work_date', from).lte('work_date', to));
}
// working = true/false sets an override; working = null goes back to the weekly pattern
export async function setOverride({ techId = null, profileId = null, date, working, note = null, absenceType = null, absenceGroup = null }) {
  const col = techId ? 'technician_id' : 'profile_id', id = techId || profileId;
  const mine = o => o[col] === id && o.work_date === date;
  if (working === null) {
    ok(await sb.from('roster_overrides').delete().eq(col, id).eq('work_date', date));
    state.overrides = (state.overrides || []).filter(o => !mine(o));
    return;
  }
  const existing = (state.overrides || []).find(mine);
  const row = ok(existing
    ? await sb.from('roster_overrides').update({ working, note: note || null, absence_type: absenceType, absence_group: absenceGroup }).eq('id', existing.id).select().single()
    : await sb.from('roster_overrides').insert({ [col]: id, work_date: date, working, note: note || null, absence_type: absenceType, absence_group: absenceGroup }).select().single());
  state.overrides = [...(state.overrides || []).filter(o => !mine(o)), row];
}


// An absence: the person is off for every day from..to, with a type (Annual / Sick / Unpaid leave, Other). One group id ties the days together.
export async function addAbsence({ techId = null, profileId = null, type, from, to, note = null }) {
  const col = techId ? 'technician_id' : 'profile_id', id = techId || profileId, group = crypto.randomUUID();
  const dates = []; for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
  if (!dates.length || dates.length > 120) throw new Error('Choose a range of up to 120 days');
  ok(await sb.from('roster_overrides').delete().eq(col, id).gte('work_date', from).lte('work_date', to));
  const rows = ok(await sb.from('roster_overrides').insert(dates.map(d => ({ [col]: id, work_date: d, working: false, note: note || null, absence_type: type, absence_group: group }))).select());
  state.overrides = [...(state.overrides || []).filter(o => !(o[col] === id && o.work_date >= from && o.work_date <= to)), ...rows];
  return rows.length;
}
export async function cancelAbsence(group) {
  ok(await sb.from('roster_overrides').delete().eq('absence_group', group));
  state.overrides = (state.overrides || []).filter(o => o.absence_group !== group);
}
// Upcoming bookings (from today, 90 days) with a live service line whose technician is not working that day.
export async function absentBookings() {
  const t0 = todayKey(), [from] = dayRange(t0), [, to] = dayRange(addDays(t0, 90));
  const bs = await fetchBookings({ from, to });
  const out = [];
  for (const b of bs) {
    if (!['Confirmed', 'Arrived', 'In Progress'].includes(b.status)) continue;
    const lines = (b.booking_lines || []).filter(l => l.status === 'active' && l.technician_id && !worksOn(l.technician_id, dateKey(new Date(l.start_at))));
    if (lines.length) out.push({ booking: b, lines });
  }
  state.attention = out;
  return out;
}
export const lineAbsent = l => !!l && l.status === 'active' && !!l.technician_id && !worksOn(l.technician_id, dateKey(new Date(l.start_at)));

// ---- controls: audit, reassign, merge, backup ----
export const auditList = (area = null, limit = 200) => rpc('audit_list', { p_area: area, p_limit: limit });
export const auditStaff = (user, action, detail = {}) => rpc('audit_staff', { p_user: user, p_action: action, p_detail: detail });
export const reassignLine = (line, tech, reason) => rpc('reassign_line', { p_line: line, p_tech: tech, p_reason: reason });
export const splitLine = (line, tech, mine, other, reason) => rpc('split_line', { p_line: line, p_tech: tech, p_price_mine: mine, p_price_other: other, p_reason: reason });
export const reassignUpcoming = (from, to, reason) => rpc('reassign_upcoming', { p_from: from, p_to: to, p_reason: reason });
export const staffOpenWork = user => rpc('staff_open_work', { p_user: user });
export const exceptionsReport = (from, to) => rpc('exceptions_report', { p_from: from, p_to: to });
export const mergeCustomers = (keep, remove) => rpc('merge_customers', { p_keep: keep, p_remove: remove });
export const noteBackup = () => rpc('note_backup');
export const lastBackup = () => rpc('last_backup');

// Download the backup now: the JSON file (for restoring) and a readable Excel copy.
// The backup is recorded (audit log, reminder goes quiet) only once the JSON file is really saved:
//  - in Chrome/Edge a "Save as" window opens first; cancelling it stops everything and nothing is recorded
//  - in other browsers the app cannot see whether a download was kept, so it asks (confirmSaved) before recording
// Returns null when the person cancelled. The Excel copy is a bonus: if it fails, the JSON is still the backup.
const saveFile = (blob, name) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
export const backupMessage = d => (d.skipped.length ? `Backup saved (some tables were not readable: ${d.skipped.join(', ')})` : d.excelFailed ? 'Backup saved, but the Excel copy could not be made. The .json file is complete.' : 'Backup saved: a .json file and an Excel copy. Keep both somewhere safe.');
export async function runBackup(confirmSaved) {
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });
  const jsonName = `pelle-e-capelli-backup-${day}.json`, xlsName = `pelle-e-capelli-backup-${day}.xlsx`;
  let handle = null;
  if (typeof window.showSaveFilePicker === 'function') {
    // must be the first thing that happens after the click, before any waiting
    try { handle = await window.showSaveFilePicker({ suggestedName: jsonName, types: [{ description: 'Backup file (JSON)', accept: { 'application/json': ['.json'] } }] }); }
    catch (e) { if (e?.name === 'AbortError') return null; handle = null; }   // any other problem: use the normal download below
  }
  const data = await exportBackup();
  const json = new Blob([JSON.stringify(data)], { type: 'application/json' });
  if (handle) { const w = await handle.createWritable(); await w.write(json); await w.close(); }
  else saveFile(json, jsonName);
  data.excelFailed = false;
  try {
    const { backupWorkbook } = await import('./backupxls.js?v=202612161837');
    const buf = await (await backupWorkbook(data)).xlsx.writeBuffer();
    await new Promise(r => setTimeout(r, 400)); // some browsers drop a second download that starts in the same instant
    saveFile(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), xlsName);
  } catch { data.excelFailed = true; }
  if (!handle && confirmSaved && !(await confirmSaved())) return null;
  try { await noteBackup(); } catch { /* the files are saved either way */ }
  return data;
}
export const BACKUP_CANCELLED = 'Backup cancelled. Nothing was recorded. Press the button again when you are ready to save it.';
export const BACKUP_ASK = 'Did the backup file (.json) save on this computer? Only press Yes once you have seen it saved.';

// ---- two-step sign-in (authenticator app) ----
export async function mfaState() {
  const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.currentLevel === 'aal2') return { need: null };
  const { data: f } = await sb.auth.mfa.listFactors();
  const totp = (f?.totp || []).find(x => x.status === 'verified');
  return totp ? { need: 'verify', factorId: totp.id } : { need: 'enrol' };
}
export async function mfaEnrol() {
  const { data: f } = await sb.auth.mfa.listFactors();
  for (const x of f?.all || []) if (x.factor_type === 'totp' && x.status === 'unverified') await sb.auth.mfa.unenroll({ factorId: x.id });
  const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: `Authenticator ${Date.now()}` });
  if (error) throw error;
  return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
}
export async function mfaVerify(factorId, code) {
  const { data: ch, error } = await sb.auth.mfa.challenge({ factorId });
  if (error) throw error;
  const { error: e2 } = await sb.auth.mfa.verify({ factorId, challengeId: ch.id, code: String(code).trim() });
  if (e2) throw e2;
}

// Notifications (Patch 35)
export async function fetchNotifications(limit = 40) {
  const { data, error } = await sb.from('notifications').select('id,tag,title,body,link,booking_id,created_at,read_at').order('created_at', { ascending: false }).limit(limit);
  if (error) throw error; return data || [];
}
export const markNotificationsRead = ids => rpc('notifications_mark_read', { p_ids: ids || null });
export const notificationsTick = () => rpc('notifications_tick', {});
export const pushSubscribe = (endpoint, p256dh, auth, label) => rpc('push_subscribe', { p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth, p_label: label });
export const pushUnsubscribe = endpoint => rpc('push_unsubscribe', { p_endpoint: endpoint });
