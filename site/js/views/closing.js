import { state, daySummary, closeDay, reopenDay, fetchClose, salonName } from '../store.js?v=202612112117';
import { h, toast, errMsg, money, confirmDialog, downloadCSV } from '../ui.js?v=202612112117';
import { todayKey, addDays, fmtDayLong, timeKey } from '../logic.js?v=202612112117';

const sum = (a, f) => a.reduce((n, x) => n + Number(f(x) || 0), 0);
const hhmm = iso => (iso ? timeKey(new Date(iso)) : '');

// Close the day: open items first, then the report. Closing locks a snapshot management can download.
export async function mount(root, { arg } = {}) {
  const role = state.profile.role, front = ['reception', 'manager'].includes(role);
  const S = { day: /^\d{4}-\d{2}-\d{2}$/.test(arg || '') ? arg : todayKey(), s: null, closed: null };
  const out = h('div', { class: 'stack' });
  const dayLabel = h('strong', {});

  async function load() {
    try {
      S.closed = await fetchClose(S.day);
      S.s = S.closed ? { ...S.closed.snapshot, closed: { closed_at: S.closed.closed_at, note: S.closed.note } } : await daySummary(S.day);
      draw();
    } catch (e) { out.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); }
  }

  const methodRows = (list, cls = '') => (list.length ? list.map(p => h('tr', {}, h('td', {}, p.method), h('td', { class: 'num' }, money(p.amount)))) : [h('tr', {}, h('td', { colspan: 2, class: 'muted' }, 'None'))]);

  function csvRows() {
    const s = S.s, rows = [[salonName(), `Daily close ${S.day}`], [], ['Completed job cards'], ['Ref', 'Customer', 'Type', 'Completed', 'Technicians', 'Subtotal', 'Discount', 'VAT', 'Total', 'Invoice no']];
    for (const j of s.jobs) rows.push([j.ref, j.customer, j.location, hhmm(j.completed_at), j.technicians, j.subtotal, j.discount, j.vat, j.total, j.invoice || '']);
    rows.push([], ['Payments by method'], ['Method', 'Amount']); s.payments.forEach(p => rows.push([p.method, p.amount]));
    rows.push([], ['Refunds approved'], ['Method', 'Amount']); s.refunds.forEach(p => rows.push([p.method, p.amount]));
    rows.push([], ['Tips collected (not sales)'], ['Technician', 'Method', 'Amount']); s.tips.forEach(t => rows.push([t.technician, t.method, t.amount]));
    rows.push([], ['Commission'], ['Technician', 'Revenue', 'Quota', 'Rate', 'Quota reached', 'Commission']); s.commission.forEach(c => rows.push([c.technician, c.revenue, c.quota, c.rate, c.met ? 'yes' : 'no', c.commission]));
    rows.push([], ['Reception share'], ['Name', 'Salon revenue', 'Target', 'Share']); s.reception.forEach(r => rows.push([r.name, r.salon_revenue, r.target, r.bonus]));
    return rows;
  }

  // The printable report: browsers offer "Save as PDF" in the print dialog
  function printReport() {
    const s = S.s, pr = document.getElementById('print-root');
    const tbl = (head, body, numFrom = 1) => h('table', { class: 'tbl plain', style: 'width:100%;margin-bottom:1rem' }, h('thead', {}, h('tr', {}, head.map((t, i) => h('th', { class: i >= numFrom ? 'num' : '' }, t)))), h('tbody', {}, body));
    pr.replaceChildren(h('div', { style: 'font-family:system-ui,sans-serif;color:#111' },
      h('h1', { style: 'margin:0' }, salonName()), h('h2', { style: 'margin:.2rem 0 1rem' }, `Daily close — ${fmtDayLong(S.day)}`),
      h('p', {}, S.closed ? `Closed ${new Date(S.closed.closed_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' })}${S.closed.note ? ` · ${S.closed.note}` : ''}` : 'Not closed yet — preview'),
      h('h3', {}, 'Sales'), tbl(['Ref', 'Customer', 'Technicians', 'Subtotal', 'Discount', 'VAT', 'Total'], s.jobs.map(j => h('tr', {}, h('td', {}, j.ref), h('td', {}, j.customer), h('td', {}, j.technicians), h('td', { class: 'num' }, money(j.subtotal)), h('td', { class: 'num' }, money(j.discount)), h('td', { class: 'num' }, money(j.vat)), h('td', { class: 'num' }, money(j.total)))), 3),
      h('p', {}, `Total sales ${money(sum(s.jobs, j => j.total))} (VAT ${money(sum(s.jobs, j => j.vat))}) · ${s.jobs.length} job card(s)`),
      h('h3', {}, 'Payments received'), tbl(['Method', 'Amount'], methodRows(s.payments)),
      h('h3', {}, 'Refunds'), tbl(['Method', 'Amount'], methodRows(s.refunds)),
      h('h3', {}, 'Tips collected'), tbl(['Technician', 'Method', 'Amount'], s.tips.length ? s.tips.map(t => h('tr', {}, h('td', {}, t.technician), h('td', {}, t.method), h('td', { class: 'num' }, money(t.amount)))) : [h('tr', {}, h('td', { colspan: 3 }, 'None'))], 2),
      h('h3', {}, 'Commission'), tbl(['Technician', 'Revenue', 'Quota', 'Commission'], s.commission.map(c => h('tr', {}, h('td', {}, c.technician), h('td', { class: 'num' }, money(c.revenue)), h('td', { class: 'num' }, c.met ? `reached (${money(c.quota, 0)})` : `not reached (${money(c.quota, 0)})`), h('td', { class: 'num' }, money(c.commission))))),
      s.reception.length ? [h('h3', {}, 'Reception share'), tbl(['Name', 'Salon revenue', 'Target', 'Share'], s.reception.map(r => h('tr', {}, h('td', {}, r.name), h('td', { class: 'num' }, money(r.salon_revenue)), h('td', { class: 'num' }, money(r.target, 0)), h('td', { class: 'num' }, money(r.bonus)))))] : null));
    window.print();
  }

  function draw() {
    const s = S.s, open = s.unresolved || [], closed = !!S.closed;
    dayLabel.textContent = fmtDayLong(S.day);
    const blocks = [];
    if (!closed) {
      blocks.push(open.length
        ? h('section', { class: 'card' }, h('h3', {}, `${open.length} thing${open.length > 1 ? 's' : ''} to sort out before closing`),
            h('div', { class: 'stack' }, open.map(u => h('a', { class: 'open-item', href: `#/jobcards/${u.booking_id}` }, h('strong', {}, u.ref), h('span', {}, `${u.customer} — ${u.text}`)))))
        : h('section', { class: 'card' }, h('h3', {}, 'Nothing left open'), h('p', { class: 'hint' }, 'Every booking is completed, cancelled or marked no-show, and nothing is waiting for approval.')));
    } else blocks.push(h('section', { class: 'card' }, h('span', { class: 'pill ok' }, `🔒 Closed ${new Date(S.closed.closed_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' })}`), S.closed.note ? h('p', {}, S.closed.note) : null));

    const sales = sum(s.jobs, j => j.total), vat = sum(s.jobs, j => j.vat), net = sales - vat, refunds = sum(s.refunds, r => r.amount);
    blocks.push(
      h('div', { class: 'kpis' },
        h('div', { class: 'kpi' }, h('strong', {}, money(sales)), h('span', {}, `Sales incl. VAT · ${s.jobs.length} job card(s)`)),
        h('div', { class: 'kpi' }, h('strong', {}, money(net)), h('span', {}, 'Sales before VAT')),
        h('div', { class: 'kpi' }, h('strong', {}, money(vat)), h('span', {}, 'VAT 5%')),
        h('div', { class: 'kpi' }, h('strong', {}, money(refunds)), h('span', {}, 'Refunds approved')),
        h('div', { class: 'kpi' }, h('strong', {}, money(sum(s.tips, t => t.amount))), h('span', {}, 'Tips collected (not sales)'))),
      h('div', { class: 'chart-grid' },
        h('section', { class: 'card' }, h('h3', {}, 'Payments received'), h('table', { class: 'tbl plain' }, h('tbody', {}, methodRows(s.payments)))),
        h('section', { class: 'card' }, h('h3', {}, 'Commission'), h('table', { class: 'tbl plain' }, h('tbody', {}, s.commission.length ? s.commission.map(c => h('tr', {}, h('td', {}, c.technician), h('td', { class: 'num' }, money(c.revenue)), h('td', {}, c.met ? h('span', { class: 'pill ok' }, 'quota reached') : h('span', { class: 'pill' }, 'below quota')), h('td', { class: 'num' }, money(c.commission)))) : [h('tr', {}, h('td', { class: 'muted' }, 'No completed work'))])))),
      s.jobs.length ? h('section', { class: 'card' }, h('h3', {}, 'Completed job cards'), h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' },
        h('thead', {}, h('tr', {}, ['Ref', 'Customer', 'Technicians', 'Completed', 'Invoice', 'Total'].map((t, i) => h('th', { class: i === 5 ? 'num' : '' }, t)))),
        h('tbody', {}, s.jobs.map(j => h('tr', {}, h('td', {}, j.ref), h('td', {}, j.customer), h('td', {}, j.technicians), h('td', {}, hhmm(j.completed_at)), h('td', {}, j.invoice || '—'), h('td', { class: 'num' }, money(j.total)))))))) : null);

    const acts = [
      h('button', { class: 'btn', type: 'button', onclick: () => downloadCSV(`daily-close-${S.day}.csv`, csvRows()) }, 'Download CSV'),
      h('button', { class: 'btn', type: 'button', onclick: printReport }, 'Download PDF'),
    ];
    if (!closed && front) acts.push(h('button', { class: 'btn primary', type: 'button', disabled: open.length > 0, onclick: async () => {
      if (!await confirmDialog(`Close ${fmtDayLong(S.day)}? The report is saved as it is now.`, 'Close the day')) return;
      try { await closeDay(S.day); toast('Day closed', 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); }
    } }, 'Close the day'));
    if (closed && role === 'manager') acts.push(h('button', { class: 'btn danger-ghost', type: 'button', onclick: async () => {
      if (!await confirmDialog('Reopen this day? The saved report is removed and can be closed again.', 'Reopen', true)) return;
      try { await reopenDay(S.day); toast('Day reopened', 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); }
    } }, 'Reopen'));
    out.replaceChildren(...blocks, h('div', { class: 'row gap wrap no-print' }, acts), h('p', { class: 'hint no-print' }, 'Download PDF opens your browser’s print window — choose “Save as PDF” as the printer.'));
  }

  const go = n => { S.day = addDays(S.day, n); load(); };
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Close the day'),
    h('div', { class: 'row gap no-print' }, h('button', { class: 'btn', type: 'button', onclick: () => go(-1) }, '‹'), h('button', { class: 'btn', type: 'button', onclick: () => { S.day = todayKey(); load(); } }, 'Today'), h('button', { class: 'btn', type: 'button', onclick: () => go(1) }, '›'), dayLabel), out);
  await load();
  return { refresh: load };
}
