// Pure scheduling / money logic — no DOM, no network, so it can be unit-tested.
import { CONFIG } from './config.js?v=202612170835';

const pad = n => String(n).padStart(2, '0');
export const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;

export const ACTIVE_STATUSES = ['Confirmed', 'Arrived', 'In Progress', 'Service Done', 'Completed'];
export const STATUSES = ['Confirmed', 'Arrived', 'In Progress', 'Service Done', 'Completed', 'Cancelled', 'No Show'];
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// ---- dates & times (everything is interpreted in CONFIG.TZ) -------------
export function toDate(dateStr, timeStr = '00:00') {
  return new Date(`${dateStr}T${timeStr.slice(0, 5)}:00${CONFIG.TZ_OFFSET}`);
}
export function dateKey(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: CONFIG.TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
export function timeKey(d) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: CONFIG.TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}
export const todayKey = () => dateKey(new Date());
export function addDays(dateStr, n) {
  const d = toDate(dateStr, '12:00');
  d.setUTCDate(d.getUTCDate() + n);
  return dateKey(d);
}
export function weekdayOf(dateStr) { return toDate(dateStr, '12:00').getUTCDay(); }
export function startOfWeek(dateStr, weekStart = 1) {
  return addDays(dateStr, -((weekdayOf(dateStr) - weekStart + 7) % 7));
}
export function dayRange(dateStr) {
  return [toDate(dateStr, '00:00').toISOString(), toDate(addDays(dateStr, 1), '00:00').toISOString()];
}
export function minutesOf(hhmm) { const [h, m] = hhmm.slice(0, 5).split(':').map(Number); return h * 60 + m; }
export function minutesToTime(m) { return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`; }
export function fmtDay(dateStr, opts = { weekday: 'short', day: 'numeric', month: 'short' }) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: CONFIG.TZ, ...opts }).format(toDate(dateStr, '12:00'));
}
export function fmtDayLong(dateStr) { return fmtDay(dateStr, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); }
export function fmtDateTime(iso) { const d = new Date(iso); return `${fmtDay(dateKey(d))} · ${timeKey(d)}`; }
export function* eachDay(fromKey, toKey) { for (let d = fromKey; d <= toKey; d = addDays(d, 1)) yield d; }

// ---- phones ---------------------------------------------------------------
// Mirrors normalize_phone() in schema.sql so lookups match the database.
export function phoneKey(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00971')) return '0' + d.slice(5);
  if (d.startsWith('971') && d.length >= 11) return '0' + d.slice(3);
  return d;
}
export function waNumber(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = CONFIG.COUNTRY_CODE + d.slice(1);
  return d;
}

// ---- services & money -----------------------------------------------------
// Lines without a kind are treated as booked services (the booking form).
const isBooked = l => (l.kind || 'booked') === 'booked';
export function totalDuration(lines) {
  return lines.filter(isBooked).reduce((s, l) => s + (Number(l.duration_mins) || 0) * (Number(l.qty) || 1), 0);
}
export function computeTotals(lines, discount = 0, vatRate = 0.05) {
  const sum = pred => lines.filter(pred).reduce((s, l) => s + Number(l.price || 0) * Number(l.qty || 1), 0);
  const booked = round2(sum(isBooked));
  const additional = round2(sum(l => l.kind === 'additional'));
  const subtotal = round2(booked + additional);
  const disc = Math.min(Math.max(Number(discount) || 0, 0), subtotal);
  const net = round2(subtotal - disc);
  const vat = round2(net * Number(vatRate));
  return { booked, additional, subtotal, discount: disc, net, vat, total: round2(net + vat) };
}

// ---- availability ---------------------------------------------------------
// busy: [{start_at, block_end}] for ONE technician. Returns free start times ('HH:MM').
export function generateSlots({ date, openTime, closeTime, slotMinutes, durationMins, bufferMins = 0, busy = [], now = new Date() }) {
  const open = minutesOf(openTime), close = minutesOf(closeTime);
  const out = [];
  const grace = slotMinutes * 60000; // allow a slot that started less than one slot ago (walk-ins)
  for (let m = open; m + durationMins <= close; m += slotMinutes) {
    const time = minutesToTime(m);
    const start = toDate(date, time).getTime();
    if (start < now.getTime() - grace) continue;
    const blockEnd = start + (durationMins + bufferMins) * 60000;
    const clash = busy.some(b => start < new Date(b.block_end).getTime() && blockEnd > new Date(b.start_at).getTime());
    if (!clash) out.push(time);
  }
  return out;
}

// Technicians who work that weekday and can do EVERY selected service.
export function qualifiedTechs(technicians, techServices, serviceIds, weekday) {
  return technicians.filter(t =>
    t.active && (t.working_days || []).includes(weekday) &&
    serviceIds.every(id => techServices.get(t.id)?.has(id)));
}

// Auto-assignment: among technicians free at the chosen time, the one with the lightest day.
export function pickTechnician(freeTechIds, busyAll) {
  const load = id => busyAll.filter(b => b.technician_id === id).length;
  return [...freeTechIds].sort((a, b) => load(a) - load(b) || a.localeCompare(b))[0];
}

// ---- calendar layout ------------------------------------------------------
// items: [{start, end}] in ms. Adds .lane and .lanes so overlapping blocks sit side by side.
export function layoutLanes(items) {
  const sorted = [...items].sort((a, b) => a.start - b.start || a.end - b.end);
  const groups = [];
  let cur = null;
  for (const it of sorted) {
    if (!cur || it.start >= cur.end) { cur = { items: [], end: it.end, laneEnds: [] }; groups.push(cur); }
    let lane = cur.laneEnds.findIndex(e => e <= it.start);
    if (lane === -1) { lane = cur.laneEnds.length; cur.laneEnds.push(it.end); } else cur.laneEnds[lane] = it.end;
    it.lane = lane;
    cur.items.push(it);
    cur.end = Math.max(cur.end, it.end);
  }
  for (const g of groups) g.items.forEach(i => { i.lanes = g.laneEnds.length; });
  return sorted;
}


// ---------------------------------------------------------------------------
// Booking planner (mirrors the database function _build_booking; the database has the last word)
// cart item: {type:'service', service, qty, techId|null}
//         or {type:'combo', combo, parts:[service…], timing:'same'|'sequential', techIds:{[serviceId]: id|null}}
// ---------------------------------------------------------------------------
const MIN = 60000;
export const priceFor = (row, loc) => (loc === 'HS' ? row.price_hs : row.price_is);

// Turn the cart into timed lines starting at startMs. Prices follow the IS/HS choice; combo price is shared by normal price.
export function expandCart(cart, loc, startMs) {
  const lines = []; let cursor = startMs; let group = 0;
  for (const it of cart) {
    group++;
    if (it.type === 'service') {
      const qty = it.qty || 1, dur = it.service.duration_mins * qty, p = priceFor(it.service, loc);
      lines.push({ group, item: it, service: it.service, name: it.service.name, code: it.service.code, qty, listPrice: p, price: p,
        techId: it.techId || null, start: cursor, end: cursor + dur * MIN });
      cursor += dur * MIN;
    } else {
      const cp = priceFor(it.combo, loc);
      const sum = round2(it.parts.reduce((a, s) => a + (priceFor(s, loc) ?? 0), 0));
      let left = cp, gEnd = cursor;
      it.parts.forEach((s, i) => {
        const lp = priceFor(s, loc);
        const alloc = i === it.parts.length - 1 ? round2(left) : (sum === 0 ? round2(cp / it.parts.length) : round2(cp * lp / sum));
        left -= alloc;
        const st = it.timing === 'sequential' ? gEnd : cursor;
        const en = st + s.duration_mins * MIN;
        lines.push({ group, item: it, service: s, name: s.name, code: s.code, qty: 1, listPrice: lp, price: alloc,
          techId: it.techIds?.[s.id] || null, start: st, end: en, combo: it.combo });
        gEnd = it.timing === 'sequential' ? en : Math.max(gEnd, en);
      });
      cursor = gEnd;
    }
  }
  return { lines, end: cursor };
}

// busy: [{technician_id, s, e}] already-blocked ranges (ms). pads: {before, after} per booking for each technician.

// Say exactly why a chosen technician cannot take a service (so the cause is never guessed)
export function cannotReason(t, l, { techServices, works, date, loc }) {
  if (!t) return 'That technician is no longer available';
  if (!t.active) return `${t.name} is inactive (Setup, Technicians)`;
  if (!techServices.get(t.id)?.has(l.service.id)) return `${t.name} is not set up for ${l.name} (Setup, Technicians, Services they can do)`;
  if (!works(t.id, date)) return `${t.name} is not working on that day (day off or absence on the Roster)`;
  if (loc === 'HS' && !t.does_home) return `${t.name} does not do home service`;
  return `${t.name} cannot do ${l.name} then`;
}

// Returns {ok, lines (with techId filled), reason}
export function assignTechnicians(lines, ctx) {
  const { technicians, techServices, busy, loc, travel = 0, buffer = 0, date, works } = ctx;
  const pad = loc === 'HS' ? { b: travel * MIN, a: travel * MIN } : { b: 0, a: buffer * MIN };
  const out = lines.map(l => ({ ...l }));
  const mine = new Map(); // techId -> assigned lines
  const clash = (tid) => {
    const ls = mine.get(tid) || [];
    const bs = Math.min(...ls.map(l => l.start)) - pad.b, be = Math.max(...ls.map(l => l.end)) + pad.a;
    return busy.some(b => b.technician_id === tid && b.s < be && bs < b.e);
  };
  const load = tid => busy.filter(b => b.technician_id === tid).reduce((a, b) => a + (b.e - b.s), 0);
  for (const l of out) {
    const can = t => t.active && techServices.get(t.id)?.has(l.service.id) && works(t.id, date) && (loc !== 'HS' || t.does_home);
    const overlap = tid => (mine.get(tid) || []).some(o => o.start < l.end && l.start < o.end);
    const tryTech = tid => {
      if (overlap(tid)) return false;
      mine.set(tid, [...(mine.get(tid) || []), l]);
      if (clash(tid)) { mine.set(tid, mine.get(tid).slice(0, -1)); return false; }
      return true;
    };
    if (l.techId) {
      const t = technicians.find(x => x.id === l.techId);
      if (!t || !can(t)) return { ok: false, lines: out, reason: cannotReason(t, l, ctx) };
      if (!tryTech(t.id)) return { ok: false, lines: out, reason: `${t.name} is busy then` };
      l.auto = false;
    } else {
      const cands = technicians.filter(can).sort((a, b) => load(a.id) - load(b.id) || a.name.localeCompare(b.name));
      const pick = cands.find(t => tryTech(t.id));
      if (!pick) return { ok: false, lines: out, reason: cands.length ? `No qualified technician is free for ${l.name}` : `No technician can do ${l.name}${loc === 'HS' ? ' at home' : ''} that day` };
      l.techId = pick.id; l.auto = true;
    }
  }
  return { ok: true, lines: out };
}

// The block(s) a booking would occupy, for display
export function blocksOf(lines, loc, travel, buffer) {
  const by = new Map();
  for (const l of lines) { const a = by.get(l.techId) || { s: Infinity, e: -Infinity }; a.s = Math.min(a.s, l.start); a.e = Math.max(a.e, l.end); by.set(l.techId, a); }
  return [...by].map(([technician_id, r]) => ({ technician_id, s: r.s - (loc === 'HS' ? travel : 0) * MIN, e: r.e + (loc === 'HS' ? travel : buffer) * MIN }));
}

// Try the requested time first, then the nearest times on the slot grid. Returns [{time, plan}] (requested first if it fits).
export function suggestTimes(cart, ctx, date, wantedHHMM, limit = 4) {
  const open = minutesOf(ctx.openTime), close = minutesOf(ctx.closeTime), step = ctx.slotMinutes;
  const want = minutesOf(wantedHHMM);
  const fits = m => {
    const start = toDate(date, minutesToTime(m)).getTime();
    const { lines, end } = expandCart(cart, ctx.loc, start);
    if (end > toDate(date, minutesToTime(close)).getTime() && !ctx.allowAfterClose) return null;
    const r = assignTechnicians(lines, { ...ctx, date });
    return r.ok ? { time: minutesToTime(m), plan: r.lines, end } : null;
  };
  const exact = fits(want);
  const grid = []; for (let m = open; m < close; m += step) grid.push(m);
  grid.sort((a, b) => Math.abs(a - want) - Math.abs(b - want) || a - b);
  const alts = []; for (const m of grid) { if (m === want) continue; const f = fits(m); if (f) alts.push(f); if (alts.length >= limit) break; }
  return { exact, alts };
}

// ---------------------------------------------------------------------------
// Job card money — mirrors the database function booking_totals()
// lines: booking_lines rows; only active + confirmed lines count; discount only when approved.
// ---------------------------------------------------------------------------
export function jobTotals(booking, lines) {
  const subtotal = round2(lines.filter(l => l.status === 'active' && l.confirmed !== false).reduce((s, l) => s + Number(l.price) * Number(l.qty), 0));
  const discount = booking.discount_status === 'approved' ? Math.min(Number(booking.discount_amount) || 0, subtotal) : 0;
  const net = round2(subtotal - discount);
  const vat = round2(net * Number(booking.vat_rate));
  return { subtotal, discount, net, vat, total: round2(net + vat) };
}

// Rank services for a type-ahead: name starts with > a word starts with > code starts with > contains anywhere
export function rankServices(items, q, limit = 5) {
  q = (q || '').trim().toLowerCase();
  const rank = it => {
    const name = it.name.toLowerCase(), code = it.code.toLowerCase();
    if (!q) return 4;
    if (name.startsWith(q)) return 0;
    if (name.split(/[\s+/-]+/).some(w => w.startsWith(q))) return 1;
    if (code.startsWith(q)) return 2;
    if (`${name} ${code} ${(it.category || '').toLowerCase()}`.includes(q)) return 3;
    return 9;
  };
  const all = items.map(it => ({ it, k: rank(it) })).filter(x => x.k < 9).sort((a, b) => a.k - b.k || a.it.name.localeCompare(b.it.name));
  return { shown: all.slice(0, limit).map(x => x.it), total: all.length };
}

// ---- POS invoice numbers ----
export const invoiceKey = t => String(t ?? '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
// '' when the number looks usable, otherwise what is wrong with it
export function invoiceProblem(t) {
  const k = invoiceKey(t);
  if (!k) return '';
  if (k.length < 3 || !/[0-9]/.test(k) || /^(.)\1*$/.test(k)) return 'This does not look like an invoice number.';
  return '';
}

// Price changes bigger than 30% (either way) deserve a second look, to catch typing slips such as 1500 for 150
export function bigPriceChanges(oldRow, newRow, keys = [['price_is', 'Salon price'], ['price_hs', 'Home price']], limit = 0.3) {
  const out = [];
  for (const [k, label] of keys) {
    const a = Number(oldRow?.[k]), b = Number(newRow?.[k]);
    if (oldRow?.[k] == null || newRow?.[k] == null || !(a > 0) || !Number.isFinite(b)) continue;
    const pct = (b - a) / a;
    if (Math.abs(pct) > limit + 1e-9) out.push({ label, from: a, to: b, pct });
  }
  return out;
}
