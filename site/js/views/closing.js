import { state, daySummary, closeDay, reopenDay, fetchClose, salonName } from '../store.js?v=202612112209';
import { h, toast, errMsg, money, confirmDialog, downloadCSV } from '../ui.js?v=202612112209';
import { CONFIG } from '../config.js?v=202612112209';
import { todayKey, addDays, fmtDayLong, timeKey } from '../logic.js?v=202612112209';

const sum = (a, f) => a.reduce((n, x) => n + Number(f(x) || 0), 0);
const tipsOf = j => (Array.isArray(j.tips) ? j.tips : []);
const payOf = j => (Array.isArray(j.pay) ? j.pay : []);
const tipSum = j => tipsOf(j).reduce((n, t) => n + Number(t.amount || 0), 0);
const fm = v => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const payText = j => { const p = payOf(j); return p.length === 1 ? p[0].method : p.map(x => `${x.method} ${fm(x.amount)}`).join('; '); };
const tipText = j => tipsOf(j).map(t => `${t.technician} ${fm(t.amount)}`).join('; ');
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
    const s = S.s, rows = [[salonName(), `Daily close ${S.day}`], [], ['Completed job cards'], ['Ref', 'Customer', 'Type', 'Completed', 'Technicians', 'Subtotal', 'Discount', 'VAT', 'Total', 'Invoice no', 'Payment', 'Tips']];
    for (const j of s.jobs) rows.push([j.ref, j.customer, j.location, hhmm(j.completed_at), j.technicians, j.subtotal, j.discount, j.vat, j.total, j.invoice || '', payText(j), tipText(j)]);
    rows.push([], ['Payments by method'], ['Method', 'Amount']); s.payments.forEach(p => rows.push([p.method, p.amount]));
    rows.push([], ['Refunds approved'], ['Method', 'Amount']); s.refunds.forEach(p => rows.push([p.method, p.amount]));
    rows.push([], ['Tips collected (not sales)'], ['Technician', 'Method', 'Amount']); s.tips.forEach(t => rows.push([t.technician, t.method, t.amount]));
    rows.push([], ['Commission'], ['Technician', 'Revenue', 'Quota', 'Rate', 'Quota reached', 'Commission']); s.commission.forEach(c => rows.push([c.technician, c.revenue, c.quota, c.rate, c.met ? 'yes' : 'no', c.commission]));
    rows.push([], ['Reception share'], ['Name', 'Salon revenue', 'Target', 'Share']); s.reception.forEach(r => rows.push([r.name, r.salon_revenue, r.target, r.bonus]));
    return rows;
  }

  // The printable report (A4): letterhead, key figures, job cards, then a separate page with all the other details.
  function printReport() {
    const s = S.s, pr = document.getElementById('print-root');
    const f2 = v => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const tbl = (head, body, foot, numFrom = 1, keep = true) => h('table', { class: 'rp-tbl' + (keep ? ' keep' : '') },
      h('thead', {}, h('tr', {}, head.map((t, i) => h('th', { class: i >= numFrom ? 'n' : '' }, t)))), h('tbody', {}, body), foot ? h('tfoot', {}, foot) : null);
    const tr = (cells, numFrom = 1) => h('tr', {}, cells.map((c, i) => h('td', { class: i >= numFrom ? 'n' : '' }, c)));
    const none = n => [h('tr', {}, h('td', { colspan: n, class: 'rp-muted' }, 'None'))];
    const sales = sum(s.jobs, j => j.total), vat = sum(s.jobs, j => j.vat), net = sales - vat;
    const stamp = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dubai', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const foot = `${salonName()} · Daily Close Report · ${S.day}`.replace(/["\\]/g, '');
    const status = S.closed ? `Closed ${new Date(S.closed.closed_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}` : 'Preview — not closed';
    const lines = arr => (arr.length ? h('div', {}, arr.map(t => h('div', {}, t))) : '—');
    const payCell = j => { const p = payOf(j); return p.length === 1 ? p[0].method : lines(p.map(x => `${x.method} ${f2(x.amount)}`)); };
    const tipCell = j => lines(tipsOf(j).map(t => `${t.technician} ${f2(t.amount)}`));
    const kp = (l, v) => h('div', {}, h('span', {}, l), h('strong', {}, v));
    const body = h('div', { class: 'rp-body' },
      h('div', { class: 'rp-hd' },
        h('div', { class: 'rp-brand' }, CONFIG.LOGO_URL ? h('img', { src: CONFIG.LOGO_URL, alt: '' }) : null, h('div', {}, h('div', { class: 'rp-nm' }, salonName()), h('div', { class: 'rp-sub' }, 'Abu Dhabi · United Arab Emirates'))),
        h('div', { class: 'rp-rt' }, h('div', { class: 'rp-tt' }, 'Daily Close Report'), h('div', {}, fmtDayLong(S.day)))),
      h('div', { class: 'rp-st' }, h('span', {}, 'Status: ', h('span', { class: 'rp-badge' }, status), S.closed && S.closed.note ? ` · ${S.closed.note}` : ''), h('span', {}, 'Generated ', h('b', {}, stamp))),
      h('div', { class: 'rp-kp' }, kp('Sales incl. VAT', `AED ${f2(sales)}`), kp('Sales before VAT', `AED ${f2(net)}`), kp('VAT', `AED ${f2(vat)}`), kp('Job cards', String(s.jobs.length))),
      h('h3', {}, 'Sales — completed job cards'),
      tbl(['Ref', 'Customer', 'Technicians', 'Payment', 'Subtotal', 'Discount', 'VAT', 'Total', 'Tips'],
        s.jobs.length ? s.jobs.map(j => h('tr', {}, h('td', {}, j.ref), h('td', {}, j.customer), h('td', {}, j.technicians), h('td', {}, payCell(j)), h('td', { class: 'n' }, f2(j.subtotal)), h('td', { class: 'n' }, f2(j.discount)), h('td', { class: 'n' }, f2(j.vat)), h('td', { class: 'n' }, f2(j.total)), h('td', { class: 'n' }, tipCell(j)))) : none(9),
        s.jobs.length ? h('tr', {}, h('td', { colspan: 4 }, 'Total (AED)'), h('td', { class: 'n' }, f2(sum(s.jobs, j => j.subtotal))), h('td', { class: 'n' }, f2(sum(s.jobs, j => j.discount))), h('td', { class: 'n' }, f2(vat)), h('td', { class: 'n' }, f2(sales)), h('td', { class: 'n' }, f2(sum(s.jobs, tipSum)))) : null, 4, false),
      h('div', { class: 'rp-page2' },
        h('div', { class: 'rp-two' },
          h('div', {}, h('h3', {}, 'Payments received'), tbl(['Method', 'Amount'], s.payments.length ? s.payments.map(p => tr([p.method, f2(p.amount)])) : none(2), s.payments.length ? tr(['Total (AED)', f2(sum(s.payments, p => p.amount))]) : null)),
          h('div', {}, h('h3', {}, 'Refunds'), tbl(['Method', 'Amount'], s.refunds.length ? s.refunds.map(p => tr([p.method, f2(p.amount)])) : none(2), s.refunds.length ? tr(['Total (AED)', f2(sum(s.refunds, p => p.amount))]) : null)),
          h('div', {}, h('h3', {}, 'Tips collected (not sales)'), tbl(['Technician', 'Method', 'Amount'], s.tips.length ? s.tips.map(t => tr([t.technician, t.method, f2(t.amount)], 2)) : none(3), s.tips.length ? tr(['Total (AED)', '', f2(sum(s.tips, t => t.amount))], 2) : null, 2))),
        h('h3', {}, 'Technician commission'),
        tbl(['Technician', 'Revenue', 'Daily quota', 'Quota', 'Commission'], s.commission.length ? s.commission.map(c => h('tr', {}, h('td', {}, c.technician), h('td', { class: 'n' }, f2(c.revenue)), h('td', { class: 'n' }, money(c.quota, 0).replace('AED', '').trim()), h('td', {}, c.met ? 'Reached' : 'Not reached'), h('td', { class: 'n' }, f2(c.commission)))) : none(5),
          s.commission.length ? h('tr', {}, h('td', {}, 'Total (AED)'), h('td', { class: 'n' }, f2(sum(s.commission, c => c.revenue))), h('td', {}), h('td', {}), h('td', { class: 'n' }, f2(sum(s.commission, c => c.commission)))) : null),
        s.reception.length ? [h('h3', {}, 'Reception share'), tbl(['Name', 'Salon revenue', 'Daily target', 'Share'], s.reception.map(r => tr([r.name, f2(r.salon_revenue), money(r.target, 0).replace('AED', '').trim(), f2(r.bonus)])))] : null,
        h('div', { class: 'rp-sg' }, h('div', {}, 'Prepared by'), h('div', {}, 'Reviewed by (Manager)'), h('div', {}, 'Approved by (Owner)')),
        h('p', { class: 'rp-note' }, 'All amounts in AED. Tips are not sales and are excluded from the totals above.')));
    // Margins are part of the report itself (repeating spacer rows), so they hold even if the print window is set to "Margins: None".
    pr.replaceChildren(h('table', { class: 'rp rp-wrap' }, h('thead', {}, h('tr', {}, h('td', { class: 'rp-top' }))), h('tbody', {}, h('tr', {}, h('td', { class: 'rp-side' }, body))), h('tfoot', {}, h('tr', {}, h('td', { class: 'rp-bot' })))));
    // Page setup is global in print, so add it just for this print and remove it afterwards (the invoice keeps its own).
    const pageCss = document.createElement('style');
    pageCss.textContent = `@page { size: A4 landscape; margin: 0 0 11mm; @bottom-left { content: "${foot}"; padding-left: 16mm; font: 7.5pt Arial, sans-serif; color: #8a91a3; } @bottom-right { content: "Page " counter(page) " of " counter(pages); padding-right: 16mm; font: 7.5pt Arial, sans-serif; color: #8a91a3; } }`;
    document.head.appendChild(pageCss);
    const oldTitle = document.title; document.title = `Daily Close Report ${S.day}`;
    window.addEventListener('afterprint', () => { pageCss.remove(); document.title = oldTitle; }, { once: true });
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
        h('thead', {}, h('tr', {}, ['Ref', 'Customer', 'Technicians', 'Payment', 'Completed', 'Invoice', 'Total', 'Tips'].map((t, i) => h('th', { class: i >= 6 ? 'num' : '' }, t)))),
        h('tbody', {}, s.jobs.map(j => h('tr', {}, h('td', {}, j.ref), h('td', {}, j.customer), h('td', {}, j.technicians), h('td', {}, payText(j) || '—'), h('td', {}, hhmm(j.completed_at)), h('td', {}, j.invoice || '—'), h('td', { class: 'num' }, money(j.total)), h('td', { class: 'num' }, tipsOf(j).length ? h('div', {}, tipsOf(j).map(t => h('div', {}, `${t.technician} ${fm(t.amount)}`))) : '—'))))))) : null);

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
