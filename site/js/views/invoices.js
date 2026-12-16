// Invoices page: every tax invoice and credit note, searchable, with totals and Export Excel.
import { sb } from '../store.js?v=202612161827';
import { h, toast, errMsg, money, setKids, pager, pageSlice } from '../ui.js?v=202612161827';
import { todayKey, addDays, fmtDateTime } from '../logic.js?v=202612161827';
import { printInvoice } from '../invoicedoc.js?v=202612161827';
import { downloadSheet } from '../xlsx.js?v=202612161827';

const n2 = v => Number(v || 0);
const dayStart = d => `${d}T00:00:00+04:00`;

export async function mount(root) {
  const S = { from: todayKey().slice(0, 8) + '01', to: todayKey(), term: '', kind: 'all', rows: [], page: 1, size: 25 };
  const body = h('div', {});
  const kpis = h('div', { class: 'kpis', style: 'margin:.8rem 0' });

  async function load() {
    setKids(body, h('p', { class: 'hint' }, 'Loading…'));
    const { data, error } = await sb.from('invoices').select('*, bookings(customer_name, ref, customers(phone))')
      .gte('issued_at', dayStart(S.from)).lt('issued_at', dayStart(addDays(S.to, 1))).order('issued_at', { ascending: false }).limit(2000);
    if (error) throw new Error(error.message);
    S.rows = data || []; draw();
  }
  const voidOf = d => d.kind === 'invoice' && d.credited_by;
  const nameOf = d => d.data?.bill_to?.name || d.bookings?.customer_name || '';
  const haystack = d => [d.number, nameOf(d), d.data?.bill_to?.company, d.data?.bill_to?.trn, d.bookings?.ref, d.bookings?.customers?.phone, d.data?.original_number].join(' ').toLowerCase();
  const shownRows = () => S.rows.filter(d => (S.kind === 'all' || d.kind === S.kind) && (!S.term.trim() || haystack(d).includes(S.term.trim().toLowerCase())));
  const num = v => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cancelledBy = d => (S.rows.find(c => c.id === d.credited_by)?.number) || '';

  function draw() {
    const rows = shownRows();
    const inv = rows.filter(d => d.kind === 'invoice').length, cn = rows.filter(d => d.kind === 'credit_note').length;
    const tx = rows.reduce((a, d) => a + n2(d.data?.totals?.taxable), 0), vat = rows.reduce((a, d) => a + n2(d.data?.totals?.vat), 0);
    const k = (l, v) => h('div', { class: 'kpi' }, h('span', { class: 'muted' }, l), h('strong', {}, v));
    setKids(kpis, k('Invoices issued', String(inv)), k('Credit notes', String(cn)), k('Net taxable', `AED ${num(tx)}`), k(`Output VAT`, `AED ${num(vat)}`));
    const shown = pageSlice(rows, S);
    setKids(body, rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'tbl inv-tbl' },
      h('thead', {}, h('tr', {}, ['Number', 'Date', 'Customer', 'Type'].map(t => h('th', {}, t)), ['Taxable', 'VAT', 'Total'].map(t => h('th', { class: 'n' }, t)), h('th', {}))),
      h('tbody', {}, shown.map(d => {
        const cn = d.kind === 'credit_note', vd = voidOf(d), cls = vd ? 'inv-void' : '';
        return h('tr', {},
          h('td', { class: 'nowrap' }, h('a', { class: `inv-link ${cls}`, href: `#/jobcards/${d.booking_id}`, title: 'Open the job card' }, d.number)),
          h('td', { class: 'nowrap' }, fmtDateTime(d.issued_at)),
          (() => {
            const extra = [d.data?.bill_to?.company, d.data?.bill_to?.trn ? `TRN ${d.data.bill_to.trn}` : null,
              cn ? `Cancels ${d.data.original_number}${d.reason ? ' · ' + d.reason : ''}` : null, vd ? `Cancelled by ${cancelledBy(d)}` : null].filter(Boolean).join(' · ');
            return h('td', { class: 'inv-cust', title: [nameOf(d), extra].filter(Boolean).join(' — ') }, nameOf(d), extra ? h('span', { class: 'muted small' }, ` · ${extra}`) : null);
          })(),
          h('td', {}, h('span', { class: `badge ${cn ? 'ds-rejected' : vd ? '' : 'ds-approved'}` }, cn ? 'Credit note' : vd ? 'Cancelled' : 'Invoice')),
          h('td', { class: `n ${cls}` }, num(d.data?.totals?.taxable)), h('td', { class: `n ${cls}` }, num(d.data?.totals?.vat)), h('td', { class: `n ${cls}` }, num(d.total)),
          h('td', { class: 'nowrap' }, h('button', { class: 'btn small', onclick: async () => { try { await printInvoice(d); } catch (e) { toast(errMsg(e), 'error'); } } }, 'Print')));
      })))) : h('p', { class: 'hint' }, 'No invoices or credit notes for these filters.'),
      h('p', { class: 'hint' }, 'Click an invoice number to open the job card (Print, Send on WhatsApp). Nothing here can be edited or deleted.'));
    const pg = pager(rows.length, S, draw); if (pg) body.append(pg);
  }

  async function exportExcel() {
    try {
      const rows = shownRows().slice().reverse();
      await downloadSheet({ fileName: `Invoices ${S.from} to ${S.to}`, sheet: 'Invoices',
        cols: [['Number', 22], ['Type', 13], ['Date', 12], ['Customer', 24], ['Company', 24], ['Customer TRN', 18], ['Job card', 16], ['Original invoice', 22], ['Status', 14], ['Taxable', 12], ['VAT', 12], ['Total', 12]],
        rows: rows.map(d => [d.number, d.kind === 'credit_note' ? 'Credit note' : 'Invoice', d.data?.issue_date || '', nameOf(d), d.data?.bill_to?.company || '', d.data?.bill_to?.trn || '', d.bookings?.ref || '',
          d.data?.original_number || '', d.kind === 'credit_note' ? 'Issued' : voidOf(d) ? 'Cancelled' : 'Valid', n2(d.data?.totals?.taxable), n2(d.data?.totals?.vat), n2(d.total)]) });
    } catch (e) { toast(errMsg(e), 'error'); }
  }

  const search = h('input', { type: 'search', placeholder: 'Invoice no., customer, company, mobile', style: 'min-width:260px', oninput: () => { S.term = search.value; S.page = 1; draw(); } });
  const from = h('input', { type: 'date', value: S.from, onchange: () => { S.from = from.value || S.from; S.page = 1; run(); } });
  const to = h('input', { type: 'date', value: S.to, onchange: () => { S.to = to.value || S.to; S.page = 1; run(); } });
  const kind = h('select', { onchange: () => { S.kind = kind.value; S.page = 1; draw(); } }, [['all', 'All documents'], ['invoice', 'Invoices'], ['credit_note', 'Credit notes']].map(([v, l]) => h('option', { value: v }, l)));
  const run = () => load().catch(e => setKids(body, h('p', { class: 'hint error' }, errMsg(e))));
  root.replaceChildren(h('div', { class: 'inv-head' }, h('h2', { class: 'view-title' }, 'Invoices'), h('button', { class: 'btn only-phone', onclick: exportExcel }, 'Export Excel')),
    h('div', { class: 'row gap wrap inv-tools' }, search, from, h('span', { class: 'muted' }, 'to'), to, kind, h('span', { style: 'flex:1' }), h('button', { class: 'btn only-desk', onclick: exportExcel }, 'Export Excel')),
    kpis, body);
  await run();
  return { refresh: run };
}
