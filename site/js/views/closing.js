import { state, daySummary, dayInvoiceIssues, closeDay, reopenDay, fetchClose, salonName, logoUrl } from '../store.js?v=202612170835';
import { h, toast, errMsg, money, confirmDialog, askDialog, openModal } from '../ui.js?v=202612170835';
import { downloadXlsx } from '../xlsx.js?v=202612170835';
import { CONFIG } from '../config.js?v=202612170835';
import { todayKey, addDays, fmtDayLong, timeKey } from '../logic.js?v=202612170835';

const num = v => Number(v || 0);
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
  const S = { day: /^\d{4}-\d{2}-\d{2}$/.test(arg || '') ? arg : todayKey(), s: null, closed: null, issues: [] };
  const out = h('div', { class: 'stack' });
  const dayLabel = h('strong', {});

  async function load() {
    try {
      S.closed = await fetchClose(S.day);
      S.s = S.closed ? { ...S.closed.snapshot, closed: { closed_at: S.closed.closed_at, note: S.closed.note } } : await daySummary(S.day);
      try { S.issues = S.closed ? (S.closed.snapshot?.invoice_issues || []) : await dayInvoiceIssues(S.day); } catch { S.issues = []; }
      draw();
    } catch (e) { out.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); }
  }

  const methodRows = (list, cls = '') => (list.length ? list.map(p => h('tr', {}, h('td', {}, p.method), h('td', { class: 'num' }, money(p.amount)))) : [h('tr', {}, h('td', { colspan: 2, class: 'muted' }, 'None'))]);

  async function exportExcel() {
    const s = S.s, f = v => v;
    try {
      await downloadXlsx({ fileName: `Daily close ${S.day}`, title: 'Daily Close Report', subtitle: fmtDayLong(S.day) + (S.closed ? ' · Closed' : ' · Not closed yet — preview'),
        kpis: [{ l: 'Sales incl. VAT', v: 'AED ' + sum(s.jobs, j => j.total).toFixed(2), cur: sum(s.jobs, j => j.total) }, { l: 'VAT', v: 'AED ' + sum(s.jobs, j => j.vat).toFixed(2), cur: sum(s.jobs, j => j.vat) }, { l: 'Job cards', v: String(s.jobs.length), cur: s.jobs.length }, { l: 'Tips collected (not sales)', v: 'AED ' + sum(s.tips, t => t.amount).toFixed(2), cur: sum(s.tips, t => t.amount) }],
        tables: [
          { sheet: 'Job cards', title: 'Completed job cards', cols: [['Ref'], ['Customer'], ['Type'], ['Completed'], ['Technicians'], ['Payment'], ['Subtotal', 'm'], ['Discount', 'm'], ['VAT', 'm'], ['Total', 'm'], ['Tips'], ['Invoice no']],
            rows: s.jobs.map(j => [j.ref, j.customer, j.location === 'HS' ? 'Home' : 'Salon', hhmm(j.completed_at), j.technicians, payOf(j).length === 1 ? payOf(j)[0].method : payOf(j).map(x => `${x.method} ${fm(x.amount)}`).join('\n'), j.subtotal, j.discount, j.vat, j.total, tipsOf(j).map(t => `${t.technician} ${fm(t.amount)}`).join('\n'), j.invoice || '']),
            foot: s.jobs.length ? ['Total', '', '', '', '', '', sum(s.jobs, j => j.subtotal), sum(s.jobs, j => j.discount), sum(s.jobs, j => j.vat), sum(s.jobs, j => j.total), '', ''] : null },
          { sheet: 'Payments', title: 'Payments by method', cols: [['Method'], ['Amount', 'm']], rows: s.payments.map(p => [p.method, p.amount]), foot: s.payments.length ? ['Total', sum(s.payments, p => p.amount)] : null },
          { sheet: 'Refunds', title: 'Refunds approved', cols: [['Method'], ['Amount', 'm']], rows: s.refunds.map(p => [p.method, p.amount]), foot: s.refunds.length ? ['Total', sum(s.refunds, p => p.amount)] : null },
          { sheet: 'Tips', title: 'Tips collected (not sales)', cols: [['Technician'], ['Method'], ['Amount', 'm']], rows: s.tips.map(t => [t.technician, t.method, t.amount]), foot: s.tips.length ? ['Total', '', sum(s.tips, t => t.amount)] : null },
          { sheet: 'Commission', title: 'Commission', cols: [['Technician'], ['Revenue', 'm'], ['Daily quota', 'm'], ['Rate', 'p'], ['Quota reached'], ['Commission', 'm']], rows: s.commission.map(c => [c.technician, c.revenue, c.quota, num(c.rate) * 100, c.met ? 'Yes' : 'No', c.commission]), foot: s.commission.length ? ['Total', sum(s.commission, c => c.revenue), '', '', '', sum(s.commission, c => c.commission)] : null },
          { sheet: 'Reception', title: 'Reception share', cols: [['Name'], ['Salon revenue', 'm'], ['Daily target', 'm'], ['Share', 'm']], rows: s.reception.map(r => [r.name, r.salon_revenue, r.target, r.bonus]) },
        ] });
    } catch (e) { toast(errMsg(e), 'error'); }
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
        h('div', { class: 'rp-brand' }, logoUrl() ? h('img', { src: logoUrl(), alt: '' }) : null, h('div', {}, h('div', { class: 'rp-nm' }, salonName()), h('div', { class: 'rp-sub' }, 'Abu Dhabi · United Arab Emirates'))),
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
    } else blocks.push(h('section', { class: 'card' }, h('span', { class: 'pill ok' }, `🔒 Closed ${new Date(S.closed.closed_at).toLocaleString('en-GB', { timeZone: 'Asia/Dubai' })}`), S.closed.note ? h('p', {}, S.closed.note) : null, S.closed.cash_counted != null ? h('p', { class: S.closed.cash_diff != 0 ? 'attn' : 'muted' }, `Cash: expected AED ${fm(S.closed.cash_expected)} · counted AED ${fm(S.closed.cash_counted)}${S.closed.cash_diff != 0 ? ` · difference AED ${fm(S.closed.cash_diff)}${S.closed.cash_reason ? ' (' + S.closed.cash_reason + ')' : ''}` : ''}`) : null));

    const missing = S.issues.filter(i => i.kind === 'missing'), differs = S.issues.filter(i => i.kind === 'differs');
    if (S.issues.length) blocks.push(h('section', { class: 'card' }, h('h3', {}, closed ? 'Invoice checks recorded at closing' : 'Invoice checks'),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' },
        h('thead', {}, h('tr', {}, ['Card', 'Customer', 'Issue', ''].map(t => h('th', {}, t)))),
        h('tbody', {}, S.issues.map(i => h('tr', {}, h('td', {}, i.ref), h('td', {}, i.customer),
          h('td', {}, h('span', { class: 'warn-pill' }, i.kind === 'missing' ? 'Invoice missing' : `POS total differs: ${money(i.pos_total)} vs ${money(i.card_total)}`)),
          h('td', { class: 'no-print' }, !closed && front ? h('a', { class: 'btn small', href: `#/jobcards/${i.booking_id}` }, i.kind === 'missing' ? 'Add invoice' : 'Review') : null)))))),
      closed ? null : h('p', { class: 'hint' }, 'A missing invoice stops the day from closing. A total that differs needs a note, then the day can close.')));
    // Commission: a summary card that opens the full table (the list can grow without changing the page layout)
    const commissionCard = s => {
      const list = s.commission || [], total = sum(list, c => c.commission), reached = list.filter(c => c.met).length;
      const details = () => openModal(`Commission · ${fmtDayLong(S.day)}`, h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Technician'), h('th', { class: 'num' }, 'Revenue'), h('th', {}, 'Quota'), h('th', { class: 'num' }, 'Commission'))),
        h('tbody', {}, list.length ? list.map(c => h('tr', {}, h('td', {}, c.technician), h('td', { class: 'num' }, money(c.revenue)),
          h('td', {}, c.met ? h('span', { class: 'pill ok' }, 'quota reached') : h('span', { class: 'pill' }, 'below quota')), h('td', { class: 'num' }, money(c.commission)))) : [h('tr', {}, h('td', { class: 'muted' }, 'No completed work'))]),
        list.length ? h('tfoot', {}, h('tr', {}, h('td', {}, h('strong', {}, 'Total')), h('td'), h('td'), h('td', { class: 'num' }, h('strong', {}, money(total))))) : null)),
        [{ label: 'Close', onClick: c => c() }]);
      return h('section', { class: 'card comm-card', role: 'button', tabindex: '0', onclick: details, onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); details(); } } },
        h('h3', {}, 'Commission'),
        h('div', { class: 'comm-mid' }, h('div', { class: 'comm-total' }, money(total)), h('div', { class: 'muted' }, list.length ? `${list.length} technician${list.length === 1 ? '' : 's'} · ${reached} reached quota` : 'No completed work')),
        h('div', { class: 'comm-foot' }, h('span', {}, 'View details'), h('span', {}, '›')));
    };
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
        commissionCard(s)),
      s.jobs.length ? h('section', { class: 'card' }, h('h3', {}, 'Completed job cards'), h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain cl-jobs' },
        h('thead', {}, h('tr', {}, ['Ref', 'Customer', 'Technicians', 'Payment', 'Completed', 'Invoice', 'Total', 'Tips'].map((t, i) => h('th', { class: i >= 6 ? 'num' : '' }, t)))),
        h('tbody', {}, s.jobs.map(j => h('tr', {}, h('td', {}, j.ref), h('td', {}, j.customer), h('td', {}, j.technicians), h('td', { class: 'cl-pay' }, payOf(j).length ? payOf(j).map(x => h('div', {}, payOf(j).length === 1 ? x.method : `${x.method} ${fm(x.amount)}`)) : '—'), h('td', {}, hhmm(j.completed_at)), h('td', {}, j.invoice || '—'), h('td', { class: 'num' }, money(j.total)), h('td', { class: 'num' }, tipsOf(j).length ? h('div', {}, tipsOf(j).map(t => h('div', {}, `${t.technician} ${fm(t.amount)}`))) : '—'))))))) : null);

    const acts = [
      h('button', { class: 'btn', type: 'button', onclick: exportExcel }, 'Download Excel'),
      h('button', { class: 'btn', type: 'button', onclick: printReport }, 'Download PDF'),
    ];
    if (!closed && front) acts.push(h('button', { class: 'btn primary', type: 'button', disabled: open.length > 0 || missing.length > 0, onclick: async () => {
      if (!await confirmDialog(`Close ${fmtDayLong(S.day)}? The report is saved as it is now.`, 'Close the day')) return;
      const cashIn = sum((S.s.payments || []).filter(p => p.method === 'Cash'), p => p.amount), cashOut = sum((S.s.refunds || []).filter(p => p.method === 'Cash'), p => p.amount);
      const expected = Math.round((cashIn - cashOut) * 100) / 100;
      const counted = await askDialog({ title: 'Cash count', message: `Expected cash in the drawer: AED ${fm(expected)} (cash payments minus cash refunds). Count the drawer and enter the amount.`, label: 'Counted cash (AED)', type: 'number', okLabel: 'Next' });
      if (counted === null) return;
      const diff = Math.round((Number(counted) - expected) * 100) / 100;
      let why = null;
      if (diff !== 0) { why = await askDialog({ title: 'Cash difference', message: `The drawer is ${diff < 0 ? 'short by' : 'over by'} AED ${fm(Math.abs(diff))}. Say why.`, label: 'Reason', okLabel: 'Close the day', danger: true }); if (why === null) return; }
      let note = null;
      if (differs.length) { note = await askDialog({ title: 'POS totals that differ', message: `${differs.length} card(s) have a POS total that differs from the card total. Write a note about it.`, label: 'Note', okLabel: 'Close the day', danger: true }); if (note === null) return; }
      try { await closeDay(S.day, note, Number(counted), why); toast('Day closed', 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); }
    } }, 'Close the day'));
    if (closed && role === 'manager') acts.push(h('button', { class: 'btn danger-ghost', type: 'button', onclick: async () => {
      const why = await askDialog({ title: 'Reopen this day', message: 'The saved report is removed and the day can be closed again. This is recorded in the audit log.', label: 'Reason', okLabel: 'Reopen', danger: true }); if (why === null) return;
      try { await reopenDay(S.day, why); toast('Day reopened', 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); }
    } }, 'Reopen'));
    out.replaceChildren(...blocks, h('div', { class: 'row gap wrap no-print cl-float' }, acts), h('p', { class: 'hint no-print' }, 'Download PDF opens your browser’s print window — choose “Save as PDF” as the printer.'));
  }

  const go = n => { S.day = addDays(S.day, n); load(); };
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Close the day'),
    h('div', { class: 'row gap no-print' }, h('button', { class: 'btn', type: 'button', onclick: () => go(-1) }, '‹'), h('button', { class: 'btn', type: 'button', onclick: () => { S.day = todayKey(); load(); } }, 'Today'), h('button', { class: 'btn', type: 'button', onclick: () => go(1) }, '›'), dayLabel), out);
  await load();
  return { refresh: load };
}
