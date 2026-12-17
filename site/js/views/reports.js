import { state, reportData, commissionDays, receptionBonusDays, exceptionsReport, salonName } from '../store.js?v=202612170835';
import { h, toast, errMsg, setKids } from '../ui.js?v=202612170835';
import { todayKey, addDays, startOfWeek, fmtDay } from '../logic.js?v=202612170835';
import { printDoc } from '../printdoc.js?v=202612170835';
import { downloadXlsx } from '../xlsx.js?v=202612170835';

const sum = (a, f) => a.reduce((n, x) => n + Number(f(x) || 0), 0);
const num = v => Number(v || 0);
const group = (arr, key) => { const m = new Map(); for (const x of arr) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); } return m; };
const byDesc = f => (a, b) => f(b) - f(a);
const LAPSED_DAYS = 60;
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const f2 = v => num(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const dLbl = d => (d ? fmtDay(d, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const pct = (a, b) => (b > 0 ? (a / b) * 100 : 0);

// column types: '' text, 'm' money, 'n' whole number, 'p' percent, 'd' date
function fmt(type, v) {
  if (v === null || v === undefined || v === '') return '—';
  if (type === 'm') return f2(v);
  if (type === 'n') return num(v).toLocaleString('en-US');
  if (type === 'p') return num(v).toFixed(1) + '%';
  if (type === 'd') return dLbl(v);
  return String(v);
}
const money = v => 'AED ' + f2(v);
const kpiM = (l, cur, prev) => ({ l, v: money(cur), cur, prev });
const kpiN = (l, cur, prev) => ({ l, v: num(cur).toLocaleString('en-US'), cur, prev });
const kpiT = (l, v) => ({ l, v: String(v) });

// ---------------------------------------------------------------- reports
// Each report turns the data of the chosen period (d) — and the previous period (p) — into key figures and tables.
const vis = () => REPORTS.filter(r => !r.only || r.only.includes(state.profile.role));
const REPORTS = [
  { id: 'full', group: 'Full report', title: 'Full report', needs: ['comm', 'recep'], compare: true, build: ctx => {
    const by = id => REPORTS.find(r => r.id === id).build(ctx);
    const { d } = ctx, sales = by('sales'), cat = by('category'), pay = by('payments'), tech = by('tech'), com = by('commission'), rec = by('reception');
    const jobRows = d.jobs.map(j => [j.day, j.ref, j.customer, j.technicians, (j.pay || []).length === 1 ? j.pay[0].method : (j.pay || []).map(x => `${x.method} ${f2(x.amount)}`).join('\n'), j.subtotal, j.discount, j.vat, j.total, (j.tips_by || []).map(t => `${t.technician} ${f2(t.amount)}`).join('\n')]);
    const names = [...new Set([...tech.tables[0].rows.map(r => r[0]), ...com.tables[0].rows.map(r => r[0])])].sort();
    const perf = names.map(n => { const a = tech.tables[0].rows.find(r => r[0] === n), c = com.tables[0].rows.find(r => r[0] === n); return [n, a ? a[1] : 0, a ? a[3] : 0, c ? c[4] : 0, c ? c[5] : 0, a ? a[5] : 0]; });
    return { kpis: sales.kpis.slice(0, 3).concat([kpiM('Tips collected', sum(d.tips, t => t.amount))]),
      tables: [{ ...sales.tables[0], title: 'Summary by day', sheet: 'Daily' }, { ...cat.tables[0], title: 'Sales by category', sheet: 'Categories' },
        { title: `Job cards — all completed (${d.jobs.length})`, cols: [['Date', 'd'], ['Ref'], ['Customer'], ['Technicians'], ['Payment'], ['Subtotal', 'm'], ['Discount', 'm'], ['VAT', 'm'], ['Total', 'm'], ['Tips']], rows: jobRows, pageBreak: true, sheet: 'Job cards',
          foot: jobRows.length ? ['Total', '', '', '', '', sum(d.jobs, j => j.subtotal), sum(d.jobs, j => j.discount), sum(d.jobs, j => j.vat), sum(d.jobs, j => j.total), sum(d.jobs, j => j.tips)] : null },
        { ...pay.tables[0], pageBreak: true, side: true, sheet: 'Payments' }, { ...pay.tables[2], title: 'Refunds', side: true, sheet: 'Refunds' }, { ...com.tables[1], side: true, sheet: 'Tips' },
        { sheet: 'Team', title: 'Technician performance & commission', cols: [['Technician'], ['Job cards', 'n'], ['Revenue', 'm'], ['Days quota reached', 'n'], ['Commission', 'm'], ['Tips', 'm']], rows: perf, foot: perf.length ? ['Total', sum(perf, r => r[1]), sum(perf, r => r[2]), sum(perf, r => r[3]), sum(perf, r => r[4]), sum(perf, r => r[5])] : null },
        ...(rec.tables[0].rows.length ? [{ ...rec.tables[0], title: 'Reception share', sheet: 'Reception' }] : [])],
      note: 'Completed job cards only, counted on the day they were completed. Revenue is before discount and VAT. Tips are not sales.', signoff: true };
  } },
  { id: 'sales', group: 'Sales', title: 'Sales summary', compare: true, build: ({ d, p }) => {
    const tot = x => ({ sales: sum(x.jobs, j => j.total), jobs: x.jobs.length, disc: sum(x.jobs, j => j.discount) });
    const c = tot(d), q = p ? tot(p) : null, avg = c.jobs ? c.sales / c.jobs : 0, pavg = q && q.jobs ? q.sales / q.jobs : null;
    const rows = [...group(d.jobs, j => j.day)].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, js]) => [day, js.length, sum(js, j => num(j.subtotal) - num(j.discount)), sum(js, j => j.vat), sum(js, j => j.discount), sum(js, j => j.total)]);
    return { kpis: [kpiM('Sales incl. VAT', c.sales, q?.sales), kpiN('Job cards', c.jobs, q?.jobs), kpiM('Average per job card', avg, pavg), { ...kpiM('Discounts given' + (c.sales ? ` (${pct(c.disc, sum(d.jobs, j => j.subtotal)).toFixed(1)}% of sales)` : ''), c.disc, q?.disc), neutral: true }],
      tables: [{ title: 'Sales by day', cols: [['Day', 'd'], ['Job cards', 'n'], ['Sales (excl. VAT)', 'm'], ['VAT', 'm'], ['Discounts', 'm'], ['Total', 'm']], rows, bar: 5,
        foot: ['Total', c.jobs, sum(d.jobs, j => num(j.subtotal) - num(j.discount)), sum(d.jobs, j => j.vat), c.disc, c.sales] }],
      note: 'Completed job cards only, counted on the day they were completed. Sales (excl. VAT) is after discounts.' };
  } },
  { id: 'service', group: 'Sales', title: 'Sales by service', build: ({ d }) => {
    const total = sum(d.lines, l => l.amount);
    const rows = [...group(d.lines, l => l.name)].map(([n, ls]) => [n, sum(ls, l => l.qty), sum(ls, l => l.amount), pct(sum(ls, l => l.amount), total)]).sort(byDesc(r => r[2]));
    return { kpis: [kpiM('Service revenue', total), kpiN('Services done', sum(d.lines, l => l.qty)), kpiN('Different services', rows.length), kpiT('Top service', rows[0] ? rows[0][0] : '—')],
      tables: [{ title: 'Services', cols: [['Service'], ['Times done', 'n'], ['Revenue', 'm'], ['Share', 'p']], rows, bar: 3, foot: ['Total', sum(rows, r => r[1]), total, rows.length ? 100 : 0] }],
      note: 'Revenue is the price of the service before discount and VAT. Combos are split into their services.' };
  } },
  { id: 'category', group: 'Sales', title: 'Sales by category', build: ({ d }) => {
    const total = sum(d.lines, l => l.amount);
    const rows = [...group(d.lines, l => l.category)].map(([n, ls]) => [n, new Set(ls.map(l => l.name)).size, sum(ls, l => l.qty), sum(ls, l => l.amount), pct(sum(ls, l => l.amount), total)]).sort(byDesc(r => r[3]));
    return { kpis: [kpiM('Service revenue', total), kpiN('Categories sold', rows.length), kpiT('Top category', rows[0] ? rows[0][0] : '—'), kpiN('Services done', sum(d.lines, l => l.qty))],
      tables: [{ title: 'Categories', cols: [['Category'], ['Different services', 'n'], ['Times done', 'n'], ['Revenue', 'm'], ['Share', 'p']], rows, bar: 4, foot: ['Total', '', sum(rows, r => r[2]), total, rows.length ? 100 : 0] }],
      note: 'Revenue is before discount and VAT.' };
  } },
  { id: 'payments', group: 'Sales', title: 'Payments & VAT', build: ({ d }) => {
    const paid = sum(d.payments, x => x.amount), ref = sum(d.refunds, x => x.amount), vat = sum(d.jobs, j => j.vat), net = sum(d.jobs, j => num(j.subtotal) - num(j.discount));
    const pm = [...group(d.payments, x => x.method)].map(([m, xs]) => [m, xs.length, sum(xs, x => x.amount)]).sort(byDesc(r => r[2]));
    const rm = [...group(d.refunds, x => x.method)].map(([m, xs]) => [m, xs.length, sum(xs, x => x.amount)]);
    return { kpis: [kpiM('Payments received', paid), kpiM('Refunds approved', ref), kpiM('Net received', paid - ref), kpiM('VAT collected', vat)],
      tables: [{ title: 'Payments received by method', cols: [['Method'], ['Payments', 'n'], ['Amount', 'm']], rows: pm, bar: 2, foot: ['Total', sum(pm, r => r[1]), paid] },
        { title: 'VAT', cols: [['Sales (excl. VAT)', 'm'], ['VAT', 'm'], ['Total incl. VAT', 'm']], rows: [[net, vat, sum(d.jobs, j => j.total)]] },
        { title: 'Refunds approved by method', cols: [['Method'], ['Refunds', 'n'], ['Amount', 'm']], rows: rm, foot: rm.length ? ['Total', sum(rm, r => r[1]), ref] : null }],
      note: 'Payments are those recorded on the job cards completed in this period. Refunds are counted on the day they were approved.' };
  } },
  { id: 'discounts', group: 'Sales', title: 'Discounts & refunds', build: ({ d }) => {
    const dj = d.jobs.filter(j => num(j.discount) > 0), sub = sum(d.jobs, j => j.subtotal);
    return { kpis: [kpiM('Discounts given', sum(dj, j => j.discount)), kpiN('Job cards with a discount', dj.length), kpiT('Share of sales', pct(sum(dj, j => j.discount), sub).toFixed(1) + '%'), kpiM('Refunds approved', sum(d.refunds, x => x.amount))],
      tables: [{ title: 'Job cards with a discount', cols: [['Date', 'd'], ['Ref'], ['Customer'], ['Subtotal', 'm'], ['Discount', 'm'], ['Discount %', 'p']], rows: dj.map(j => [j.day, j.ref, j.customer, j.subtotal, j.discount, pct(j.discount, j.subtotal)]), foot: dj.length ? ['Total', '', '', sum(dj, j => j.subtotal), sum(dj, j => j.discount), pct(sum(dj, j => j.discount), sum(dj, j => j.subtotal))] : null },
        { title: 'Refunds approved', cols: [['Date', 'd'], ['Ref'], ['Customer'], ['Method'], ['Amount', 'm'], ['Reason']], rows: d.refunds.map(x => [x.day, x.ref, x.customer, x.method, x.amount, x.reason]), foot: d.refunds.length ? ['Total', '', '', '', sum(d.refunds, x => x.amount), ''] : null }] };
  } },
  { id: 'tech', group: 'Team', title: 'Technician performance', build: ({ d }) => {
    const rows = [...group(d.lines, l => l.technician)].map(([n, ls]) => { const jobs = new Set(ls.map(l => l.booking_id)).size, rev = sum(ls, l => l.amount); return [n, jobs, sum(ls, l => l.qty), rev, jobs ? rev / jobs : 0, sum(d.tips.filter(t => t.technician === n), t => t.amount)]; }).sort(byDesc(r => r[3]));
    const rev = sum(rows, r => r[3]);
    return { kpis: [kpiM('Team revenue', rev), kpiN('Services done', sum(rows, r => r[2])), kpiT('Top technician', rows[0] ? rows[0][0] : '—'), kpiM('Tips collected', sum(d.tips, t => t.amount))],
      tables: [{ title: 'By technician', cols: [['Technician'], ['Job cards', 'n'], ['Services', 'n'], ['Revenue', 'm'], ['Average per job card', 'm'], ['Tips', 'm']], rows, bar: 3, foot: ['Total', '', sum(rows, r => r[2]), rev, '', sum(rows, r => r[5])] }],
      note: 'Revenue is the price of the services each technician did, before discount and VAT. A job card with several technicians counts for each of them.' };
  } },
  { id: 'commission', group: 'Team', title: 'Commission & tips', needs: ['comm'], build: ({ d, comm }) => {
    const rows = [...group(comm, c => c.name)].map(([n, cs]) => [n, cs.length, sum(cs, c => c.jobs), sum(cs, c => c.revenue), cs.filter(c => c.quota_met).length, sum(cs, c => c.commission)]).sort(byDesc(r => r[5]));
    const methods = [...new Set(d.tips.map(t => t.method))].sort();
    const names = [...new Set([...rows.map(r => r[0]), ...d.tips.map(t => t.technician)])].sort();
    const tipRows = names.map(n => { const ts = d.tips.filter(t => t.technician === n); return [n, ...methods.map(m => sum(ts.filter(t => t.method === m), t => t.amount)), sum(ts, t => t.amount)]; });
    return { kpis: [kpiM('Commission earned', sum(rows, r => r[5])), kpiM('Revenue', sum(rows, r => r[3])), kpiM('Tips collected', sum(d.tips, t => t.amount)), kpiN('Days quota reached', sum(rows, r => r[4]))],
      tables: [{ title: 'Commission', cols: [['Technician'], ['Days worked', 'n'], ['Job cards', 'n'], ['Revenue', 'm'], ['Days quota reached', 'n'], ['Commission', 'm']], rows, foot: ['Total', '', sum(rows, r => r[2]), sum(rows, r => r[3]), sum(rows, r => r[4]), sum(rows, r => r[5])] },
        { title: 'Tips collected (not sales)', cols: [['Technician'], ...methods.map(m => [m, 'm']), ['Total', 'm']], rows: tipRows, foot: tipRows.length ? ['Total', ...methods.map((m, i) => sum(tipRows, r => r[i + 1])), sum(tipRows, r => r[r.length - 1])] : null }],
      note: 'Commission follows each technician’s daily quota and rate. Tips are not part of sales or commission.' };
  } },
  { id: 'reception', group: 'Team', title: 'Reception share', needs: ['recep'], build: ({ recep }) => {
    const rows = [...group(recep, r => r.full_name)].map(([n, rs]) => [n, rs.length, rs.filter(r => num(r.bonus) > 0).length, sum(rs, r => r.bonus)]).sort(byDesc(r => r[3]));
    const daysSet = new Set(recep.map(r => r.day)), met = new Set(recep.filter(r => num(r.bonus) > 0).map(r => r.day));
    return { kpis: [kpiM('Reception share paid', sum(rows, r => r[3])), kpiN('Days worked (team)', daysSet.size), kpiN('Days target met', met.size), kpiT('Target met', daysSet.size ? pct(met.size, daysSet.size).toFixed(0) + '% of days' : '—')],
      tables: [{ title: 'By reception staff', cols: [['Name'], ['Days worked', 'n'], ['Days target met', 'n'], ['Share', 'm']], rows, foot: ['Total', '', '', sum(rows, r => r[3])] }],
      note: 'The share is paid on days the salon reaches its daily target and the person was working (roster).' };
  } },
  { id: 'exceptions', group: 'Controls', title: 'Exceptions', only: ['manager', 'owner'], needs: ['exc'], build: ({ exc }) => {
    const items = (exc?.items || []), people = (exc?.by_person || []);
    return { kpis: items.map(i => (i.amount == null ? kpiN(i.label, i.count) : { ...kpiM(i.label, i.amount), v: `${num(i.count)} · ${money(i.amount)}` })),
      tables: [{ title: 'Exceptions in the period', cols: [['Item'], ['Count', 'n'], ['Amount', 'm']], rows: items.map(i => [i.label, i.count, i.amount]) },
        { title: 'By person', cols: [['Name'], ['Discounts', 'n'], ['Discount amount', 'm'], ['Refunds', 'n'], ['Refund amount', 'm'], ['Reopens', 'n']], rows: people.map(p => [p.name, p.discounts, p.discount_amount, p.refunds, p.refund_amount, p.reopens]) }],
      note: 'Discounts and refunds are counted on the day they were approved. Cash variances come from the cash count when a day was closed. Every item is also in the audit log.' };
  } },
  { id: 'newret', group: 'Customers', title: 'New vs returning', build: ({ d }) => {
    const cs = [...group(d.jobs.filter(j => j.customer_id), j => j.customer_id)].map(([, js]) => ({ name: js[0].customer, phone: js[0].phone, visits: js.length, spent: sum(js, j => j.total), isNew: !js[0].prior }));
    const nw = cs.filter(c => c.isNew).length;
    return { kpis: [kpiN('Customers served', cs.length), kpiN('New customers', nw), kpiN('Returning customers', cs.length - nw), kpiT('Returning share', cs.length ? pct(cs.length - nw, cs.length).toFixed(0) + '%' : '—')],
      tables: [{ title: 'Customers served', cols: [['Customer'], ['Mobile'], ['Visits', 'n'], ['Spent', 'm'], ['Status']], rows: cs.sort(byDesc(c => c.spent)).map(c => [c.name, c.phone, c.visits, c.spent, c.isNew ? 'New' : 'Returning']), foot: ['Total', '', sum(cs, c => c.visits), sum(cs, c => c.spent), ''] }],
      note: 'New = the customer had no completed visit before this period.' };
  } },
  { id: 'top', group: 'Customers', title: 'Top customers', build: ({ d }) => {
    const cs = [...group(d.jobs.filter(j => j.customer_id), j => j.customer_id)].map(([, js]) => ({ name: js[0].customer, phone: js[0].phone, visits: js.length, spent: sum(js, j => j.total), last: js.map(j => j.day).sort().pop() })).sort(byDesc(c => c.spent));
    const top = cs.slice(0, 20);
    return { kpis: [kpiN('Customers served', cs.length), kpiM('Total spent', sum(cs, c => c.spent)), kpiM('Average per customer', cs.length ? sum(cs, c => c.spent) / cs.length : 0), kpiT('Top customer', top[0] ? top[0].name : '—')],
      tables: [{ title: 'Top 20 customers by spend', cols: [['Customer'], ['Mobile'], ['Visits', 'n'], ['Spent (incl. VAT)', 'm'], ['Average per visit', 'm'], ['Last visit', 'd']], rows: top.map(c => [c.name, c.phone, c.visits, c.spent, c.visits ? c.spent / c.visits : 0, c.last]), bar: 3 }] };
  } },
  { id: 'lapsed', group: 'Customers', title: 'Lapsed customers', build: ({ today, d }) => {
    const cs = d.allCustomers.filter(c => c.visits > 0 && c.last_visit && days(c.last_visit, today) > LAPSED_DAYS).sort(byDesc(c => c.spent));
    return { kpis: [kpiN('Lapsed customers', cs.length), kpiM('Their total spend', sum(cs, c => c.spent)), kpiT('Lapsed after', LAPSED_DAYS + ' days'), kpiN('Blacklisted among them', cs.filter(c => c.blacklisted).length)],
      tables: [{ title: `Customers not seen for more than ${LAPSED_DAYS} days`, cols: [['Customer'], ['Mobile'], ['Visits', 'n'], ['Spent (incl. VAT)', 'm'], ['Last visit', 'd'], ['Days ago', 'n']], rows: cs.map(c => [c.name, c.phone, c.visits, c.spent, c.last_visit, days(c.last_visit, today)]) }],
      note: 'Not affected by the date range: this always shows the position as of today.' };
  } },
  { id: 'blacklist', group: 'Customers', title: 'Blacklisted', build: ({ d }) => {
    const cs = d.allCustomers.filter(c => c.blacklisted).sort((a, b) => ((b.since || '') < (a.since || '') ? -1 : 1));
    return { kpis: [kpiN('Blacklisted customers', cs.length), kpiN('With visits', cs.filter(c => c.visits > 0).length)],
      tables: [{ title: 'Blacklisted customers', cols: [['Customer'], ['Mobile'], ['Reason'], ['Since', 'd'], ['Visits', 'n']], rows: cs.map(c => [c.name, c.phone, c.reason, c.since, c.visits]) }],
      note: 'Not affected by the date range. The flag is a warning only.' };
  } },
  { id: 'status', group: 'Bookings', title: 'Bookings by status', build: ({ d }) => {
    const total = d.bookings.length, order = ['Confirmed', 'Arrived', 'In Progress', 'Service Done', 'Completed', 'Cancelled', 'No Show'];
    const by = group(d.bookings, b => b.status);
    const rows = order.filter(s => by.has(s)).map(s => [s, by.get(s).length, pct(by.get(s).length, total)]);
    const loc = [['Salon', d.bookings.filter(b => b.location !== 'HS').length], ['Home', d.bookings.filter(b => b.location === 'HS').length]].filter(r => r[1]).map(r => [...r, pct(r[1], total)]);
    return { kpis: [kpiN('Bookings', total), kpiT('Completed', total ? pct((by.get('Completed') || []).length, total).toFixed(0) + '%' : '—'), kpiT('Cancelled or no-show', total ? pct((by.get('Cancelled') || []).length + (by.get('No Show') || []).length, total).toFixed(0) + '%' : '—'), kpiN('Home bookings', loc.find(r => r[0] === 'Home')?.[1] || 0)],
      tables: [{ title: 'By status', cols: [['Status'], ['Bookings', 'n'], ['Share', 'p']], rows, bar: 2, foot: ['Total', total, total ? 100 : 0] }, { title: 'By type', cols: [['Type'], ['Bookings', 'n'], ['Share', 'p']], rows: loc, bar: 2 }],
      note: 'Bookings are counted on the day they were booked for.' };
  } },
  { id: 'noshow', group: 'Bookings', title: 'No-shows & cancellations', build: ({ d }) => {
    const bs = d.bookings.filter(b => ['Cancelled', 'No Show'].includes(b.status)), n = d.bookings.length;
    return { kpis: [kpiN('Cancelled', bs.filter(b => b.status === 'Cancelled').length), kpiN('No-shows', bs.filter(b => b.status === 'No Show').length), kpiT('Share of bookings', n ? pct(bs.length, n).toFixed(1) + '%' : '—'), kpiN('Total bookings', n)],
      tables: [{ title: 'Cancelled and no-show bookings', cols: [['Date', 'd'], ['Ref'], ['Customer'], ['Mobile'], ['Type'], ['Status']], rows: bs.map(b => [b.day, b.ref, b.customer, b.phone, b.location === 'HS' ? 'Home' : 'Salon', b.status]) }] };
  } },
  { id: 'busy', group: 'Bookings', title: 'Busiest days & hours', build: ({ d }) => {
    const bs = d.bookings.filter(b => !['Cancelled', 'No Show'].includes(b.status)), n = bs.length;
    const dayRows = [1, 2, 3, 4, 5, 6, 0].map(w => [DOW[w], bs.filter(b => b.dow === w).length]).map(r => [...r, pct(r[1], n)]);
    const hours = [...new Set(bs.map(b => b.hour))].sort((a, b) => a - b).map(hh => [String(hh).padStart(2, '0') + ':00', bs.filter(b => b.hour === hh).length]).map(r => [...r, pct(r[1], n)]);
    const topD = [...dayRows].sort(byDesc(r => r[1]))[0], topH = [...hours].sort(byDesc(r => r[1]))[0];
    return { kpis: [kpiN('Bookings counted', n), kpiT('Busiest day', topD && topD[1] ? topD[0] : '—'), kpiT('Busiest hour', topH ? topH[0] : '—'), kpiT('Average per day', n ? (n / Math.max(1, new Set(bs.map(b => b.day)).size)).toFixed(1) : '—')],
      tables: [{ title: 'By day of the week', cols: [['Day'], ['Bookings', 'n'], ['Share', 'p']], rows: dayRows, bar: 1 }, { title: 'By start hour', cols: [['Hour'], ['Bookings', 'n'], ['Share', 'p']], rows: hours, bar: 1 }],
      note: 'Cancelled and no-show bookings are not counted. The hour is the time the booking starts.' };
  } },
];

// ---------------------------------------------------------------- period
function presets() {
  const t = todayKey(), ws = startOfWeek(t), m1 = t.slice(0, 8) + '01';
  const prevMonthEnd = addDays(m1, -1), prevMonthStart = prevMonthEnd.slice(0, 8) + '01';
  return [['today', 'Today', t, t], ['yesterday', 'Yesterday', addDays(t, -1), addDays(t, -1)], ['week', 'This week', ws, t], ['month', 'This month', m1, t], ['lastmonth', 'Last month', prevMonthStart, prevMonthEnd]];
}
const prevRange = (from, to) => { const n = days(from, to) + 1; return [addDays(from, -n), addDays(from, -1)]; };
const delta = k => {
  if (k.prev === undefined || k.prev === null || !(num(k.prev) > 0)) return null;
  const ch = ((num(k.cur) - num(k.prev)) / num(k.prev)) * 100;
  if (Math.abs(ch) < 0.05) return h('em', { class: 'rep-delta' }, '= same as previous period');
  return h('em', { class: 'rep-delta ' + (k.neutral ? '' : ch > 0 ? 'up' : 'down') }, (ch > 0 ? '▲ ' : '▼ ') + Math.abs(ch).toFixed(0) + '% vs previous period');
};

export async function mount(root) {
  const P = presets();
  const S = { preset: 'month', from: P[3][2], to: P[3][3], rep: 'sales', cache: new Map(), result: null };
  const out = h('div', { class: 'rep-out' });
  const chips = h('div', { class: 'row gap wrap rep-chips' });
  const fromIn = h('input', { type: 'date', 'aria-label': 'From', onchange: () => { if (fromIn.value) { S.from = fromIn.value; S.preset = 'custom'; if (S.to < S.from) S.to = S.from; run(); } } });
  const toIn = h('input', { type: 'date', 'aria-label': 'To', onchange: () => { if (toIn.value) { S.to = toIn.value; S.preset = 'custom'; if (S.from > S.to) S.from = S.to; run(); } } });
  const list = h('nav', { class: 'rep-list', 'aria-label': 'Reports' });
  const picker = h('select', { class: 'rep-pick', 'aria-label': 'Report', onchange: () => { S.rep = picker.value; run(); } }, [...group(vis(), r => r.group)].map(([g, rs]) => h('optgroup', { label: g }, rs.map(r => h('option', { value: r.id }, r.title)))));
  const rangeLbl = h('strong', { class: 'rep-range' });
  // phone view: From/To with small labels, a second report drop-down next to Show, and the download buttons on the title line
  const fromW = h('label', { class: 'rep-date' }, h('span', { class: 'rep-date-lbl' }, 'From'), fromIn);
  const toW = h('label', { class: 'rep-date' }, h('span', { class: 'rep-date-lbl' }, 'To'), toIn);
  const pickerTop = h('select', { class: 'rep-pick-top', 'aria-label': 'Report', onchange: () => { S.rep = pickerTop.value; run(); } }, [...group(vis(), r => r.group)].map(([g, rs]) => h('optgroup', { label: g }, rs.map(r => h('option', { value: r.id }, r.title)))));
  const pickerTopW = h('label', { class: 'rep-pick-topw only-phone' }, h('span', {}, 'Report'), pickerTop);
  const topDl = h('div', { class: 'rep-dl-top only-phone' },
    h('button', { class: 'btn', type: 'button', onclick: () => { if (S.result) exportExcel(REPORTS.find(r => r.id === S.rep), S.result); } }, 'Excel'),
    h('button', { class: 'btn', type: 'button', onclick: () => { if (S.result) exportPDF(REPORTS.find(r => r.id === S.rep), S.result); } }, 'PDF'));

  const rangeText = () => (S.from === S.to ? dLbl(S.from) : `${dLbl(S.from)} – ${dLbl(S.to)}`);
  const get = async (from, to) => { const k = from + '|' + to; if (!S.cache.has(k)) S.cache.set(k, reportData(from, to)); try { return await S.cache.get(k); } catch (e) { S.cache.delete(k); throw e; } };

  function drawChrome() {
    setKids(chips, P.map(([k, l]) => h('button', { class: 'chip' + (S.preset === k ? ' on' : ''), type: 'button', onclick: () => { const x = P.find(p => p[0] === k); S.preset = k; S.from = x[2]; S.to = x[3]; run(); } }, l)), h('button', { class: 'chip' + (S.preset === 'custom' ? ' on' : ''), type: 'button', onclick: () => { S.preset = 'custom'; drawChrome(); } }, 'Custom'));
    fromIn.value = S.from; toIn.value = S.to; fromW.hidden = toW.hidden = fromIn.hidden = toIn.hidden = S.preset !== 'custom'; pickerTop.value = S.rep;
    rangeLbl.textContent = rangeText(); picker.value = S.rep;
    setKids(list, [...group(vis(), r => r.group)].map(([g, rs]) => h('div', {}, h('h4', {}, g), rs.map(r => h('a', { href: 'javascript:void(0)', class: S.rep === r.id ? 'on' : '', onclick: () => { S.rep = r.id; run(); } }, r.title)))));
  }

  const tableEl = t => {
    const max = t.bar !== undefined ? Math.max(...t.rows.map(r => num(r[t.bar])), 0) : 0;
    return h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl rep-tbl' },
      h('thead', {}, h('tr', {}, t.cols.map(c => h('th', { class: ['m', 'n', 'p'].includes(c[1]) ? 'num' : '' }, c[0])), t.bar !== undefined ? h('th', { class: 'rep-barcol' }) : null)),
      h('tbody', {}, t.rows.length ? t.rows.map(r => h('tr', {}, r.map((v, i) => h('td', { class: ['m', 'n', 'p'].includes(t.cols[i][1]) ? 'num' : '' }, fmt(t.cols[i][1], v))), t.bar !== undefined ? h('td', { class: 'rep-barcol' }, max > 0 ? h('div', { class: 'rep-bar', style: `width:${Math.max(2, (num(r[t.bar]) / max) * 100)}%` }) : null) : null)) : [h('tr', {}, h('td', { colspan: t.cols.length + 1, class: 'rep-none' }, 'No data for this period.'))]),
      t.foot && t.rows.length ? h('tfoot', {}, h('tr', {}, t.foot.map((v, i) => h('td', { class: ['m', 'n', 'p'].includes(t.cols[i][1]) ? 'num' : '' }, i === 0 ? v : fmt(t.cols[i][1], v))), t.bar !== undefined ? h('td', {}) : null)) : null));
  };
  const cellsOf = (t, rows) => rows.map(r => r.map((v, i) => fmt(t.cols[i][1], v)));

  function drawResult() {
    const rep = REPORTS.find(r => r.id === S.rep), res = S.result;
    setKids(out,
      h('div', { class: 'rep-head' }, h('div', {}, h('h3', {}, rep.title), h('div', { class: 'muted' }, rangeText(), rep.compare && res.compareLabel ? ` · compared with ${res.compareLabel}` : '')),
        h('div', { class: 'row gap wrap rep-dl' }, h('button', { class: rep.id === 'full' ? 'btn primary' : 'btn', type: 'button', onclick: () => exportExcel(rep, res) }, h('span', { class: 'dl-long' }, 'Download\u00a0'), 'Excel'), h('button', { class: 'btn', type: 'button', onclick: () => exportPDF(rep, res) }, h('span', { class: 'dl-long' }, 'Download\u00a0'), 'PDF'))),
      h('div', { class: 'kpis' }, res.kpis.map(k => h('div', { class: 'kpi' }, h('strong', {}, k.v), h('span', {}, k.l), delta(k)))),
      res.tables.map(t => h('section', { class: 'card' }, h('h3', {}, t.title), tableEl(t))),
      res.note ? h('p', { class: 'hint' }, res.note) : null);
  }

  const fileBase = rep => `${rep.title} ${S.from}${S.to === S.from ? '' : ' to ' + S.to}`.replace(/[&#'"]/g, '');
  async function exportExcel(rep, res) {
    try {
      await downloadXlsx({ fileName: fileBase(rep), title: rep.title, subtitle: rangeText(), kpis: res.kpis, note: res.note,
        tables: res.tables.map(t => ({ sheet: t.sheet || t.title, title: t.title, cols: t.cols.map(c => [c[0], c[1] || '']), rows: t.rows, foot: t.foot })) });
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  function exportPDF(rep, res) {
    printDoc({ title: rep.title, subtitle: rangeText(), kpis: res.kpis.map(k => ({ l: k.l, v: k.v })), note: res.note, signoff: !!res.signoff,
      fileName: `${rep.title} ${S.from}${S.to === S.from ? '' : ' to ' + S.to}`.replace(/[&#'"]/g, ''),
      sections: res.tables.map(t => ({ title: t.title, side: t.side, pageBreak: t.pageBreak, cols: t.cols.map(c => ({ t: c[0], num: ['m', 'n', 'p'].includes(c[1]) })), rows: cellsOf(t, t.rows), foot: t.foot && t.rows.length ? t.foot.map((v, i) => (i === 0 ? v : fmt(t.cols[i][1], v))) : null })) });
  }
  // the chosen report, or always the full one for the "Download full report" button
  async function compute(rep) {
    const [pf, pt] = prevRange(S.from, S.to);
    const [d, p, comm, recep, exc] = await Promise.all([get(S.from, S.to), rep.compare ? get(pf, pt) : null,
      (rep.needs || []).includes('comm') ? commissionDays(S.from, S.to) : null, (rep.needs || []).includes('recep') ? receptionBonusDays(S.from, S.to) : null, (rep.needs || []).includes('exc') ? exceptionsReport(S.from, S.to) : null]);
    const built = rep.build({ d: { ...d, allCustomers: d.customers || [] }, p, comm: comm || [], recep: recep || [], exc: exc || null, today: todayKey(), from: S.from, to: S.to });
    return { ...built, compareLabel: rep.compare ? `${dLbl(pf)}${pf === pt ? '' : ' – ' + dLbl(pt)}` : '' };
  }

  let seq = 0;
  async function run() {
    const my = ++seq; drawChrome();
    setKids(out, h('p', { class: 'hint' }, 'Loading…'));
    try {
      const rep = REPORTS.find(r => r.id === S.rep);
      const res = await compute(rep);
      if (my !== seq) return;
      S.result = res;
      drawResult();
    } catch (e) { if (my === seq) setKids(out, h('p', { class: 'hint error' }, errMsg(e) + ' — if this says the function does not exist, run Patch 09 in Supabase.')); }
  }

  root.replaceChildren(h('div', { class: 'cal-toolbar' }, h('div', { class: 'rep-titlerow' }, h('h2', { class: 'view-title' }, 'Reports'), topDl), h('div', { class: 'row gap wrap' }, chips, pickerTopW, fromW, toW, rangeLbl)),
    h('div', { class: 'rep-grid' }, list, h('div', { class: 'rep-main' }, picker, out)));
  await run();
  return { refresh: run };
}
