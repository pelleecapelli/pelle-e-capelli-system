// The readable half of the backup: one Excel workbook with a sheet per table.
// Codes are replaced by names (technician, service, customer, booking, staff member) and times are shown in Abu Dhabi time.
import { buildXlsx } from './xlsx.js?v=202612161645';

const SHEETS = { settings: 'Settings', areas: 'Areas', technicians: 'Technicians', services: 'Services', combos: 'Combos', combo_items: 'Combo items', technician_services: 'Technician skills',
  customers: 'Customers', bookings: 'Bookings', booking_lines: 'Booking services', booking_events: 'Booking history', booking_notes: 'Booking notes', booking_payments: 'Payments',
  booking_tips: 'Tips', booking_refunds: 'Refunds', tip_payouts: 'Tip payouts', daily_closes: 'Day closes', commission_rules: 'Commission rules', salon_targets: 'Salon targets',
  roster_overrides: 'Days off', customer_phones: 'Other phone numbers', profiles: 'Staff', audit_log: 'Audit log' };
const INTS = /(^|_)(mins|qty|position|slot|minutes|days|day_no|group_no|no|count)($|_)/;
const LABELS = { price_is: 'Price in salon', price_hs: 'Price at home', discount_pct: 'Discount %', working_days: 'Working days' };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const title = k => {
  if (LABELS[k]) return LABELS[k]; const t = k.replace(/_id$/, '').replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
const dubai = v => new Date(v).toLocaleString('sv-SE', { timeZone: 'Asia/Dubai' }).slice(0, 16);

export function sheetsFrom(data) {
  const T = data.tables, names = new Map();
  const add = (rows, key, f) => (rows || []).forEach(r => { if (r[key]) names.set(r[key], f(r)); });
  add(T.technicians, 'id', r => r.name); add(T.services, 'id', r => r.name); add(T.combos, 'id', r => r.name); add(T.areas, 'id', r => r.name);
  add(T.customers, 'id', r => `${r.name}${r.phone ? ' (' + r.phone + ')' : ''}`); add(T.bookings, 'id', r => r.ref);
  add(T.profiles, 'user_id', r => r.full_name || r.user_id);
  const pk = t => (t === 'profiles' ? 'user_id' : t === 'daily_closes' ? 'day' : 'id');
  const plain = v => {
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (Array.isArray(v)) return v.every(x => Number.isInteger(x) && x >= 0 && x <= 6) && v.length ? v.map(x => DAYS[x]).join(', ') : v.join(', ');
    if (typeof v === 'object') return JSON.stringify(v);
    if (typeof v === 'string') {
      if (v.startsWith('data:')) return '(image: see the JSON file)';
      if (names.has(v)) return names.get(v);
      if (/^\d{4}-\d\d-\d\dT/.test(v)) return dubai(v);
      return v.length > 2000 ? v.slice(0, 2000) + ' …(cut: see the JSON file)' : v;
    }
    return v;
  };
  const tables = [];
  for (const [t, rows] of Object.entries(T)) {
    const sheet = SHEETS[t] || t;
    if (t === 'settings') {   // one row with many columns reads badly: show Setting / Value instead
      const r0 = rows[0] || {};
      tables.push({ sheet, title: sheet, cols: [['Setting', 'x', 30], ['Value', 'x', 40]], rows: Object.keys(r0).filter(k => k !== 'id').map(k => [title(k), plain(r0[k])]) });
      continue;
    }
    const keys = rows.length ? Object.keys(rows[0]) : [];
    const own = pk(t), order = [...keys.filter(k => k !== own), ...(keys.includes(own) ? [own] : [])];
    const cols = order.map(k => {
      const vals = rows.map(r => r[k]).filter(v => v !== null && v !== undefined);
      const isDate = k === own && t === 'daily_closes' || (vals.length && vals.every(v => /^\d{4}-\d\d-\d\d$/.test(String(v))));
      const isNum = vals.length && vals.every(v => typeof v === 'number' || (typeof v === 'string' && v !== '' && /^-?\d+(\.\d+)?$/.test(v) && /(price|amount|total|vat|cash|tip|fee|discount|commission|quota|expected|counted|diff|rate|pct|target|travel)/.test(k)));
      const type = isDate ? 'd' : isNum ? (INTS.test(k) || vals.every(v => Number.isInteger(Number(v)) && !/(price|amount|total|vat|cash|tip|fee|discount|commission|quota|expected|counted|diff|rate|pct|target)/.test(k)) ? 'n' : 'm') : 'x';
      const label = k === own ? (k === 'day' ? 'Day' : 'Record ID') : title(k);
      return [label, type, /(notes?|reason|detail|body|address)/.test(k) ? 40 : undefined];
    });
    tables.push({ sheet, title: sheet, cols, empty: 'Nothing recorded yet.', rows: rows.map(r => order.map(k => (k === own && t !== 'daily_closes' ? r[k] : plain(r[k])))) });
  }
  return tables;
}

export async function backupWorkbook(data) {
  const tables = sheetsFrom(data), day = new Date(data.exported_at).toLocaleDateString('en-CA', { timeZone: 'Asia/Dubai' });
  return buildXlsx({ title: 'Backup (readable copy)', subtitle: `Downloaded ${dubai(data.exported_at)} (Abu Dhabi time)`,
    kpis: [{ l: 'Backup date', v: day }, ...tables.filter(t => t.sheet !== 'Settings').map(t => ({ l: t.title, v: `${t.rows.length} row${t.rows.length === 1 ? '' : 's'}` }))],
    note: data.skipped?.length ? `Not readable at backup time: ${data.skipped.join(', ')}. The JSON file is the one to restore from.` : 'The .json file downloaded with this one is the copy used to restore data. Do not edit this workbook and expect changes to come back.',
    tables });
}
