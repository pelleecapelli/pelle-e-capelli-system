// Tax invoice / tax credit note as a real A4 PDF (selectable text), plus print and WhatsApp sharing.
// The document is drawn from the frozen snapshot stored with the invoice (invoices.data), never from live data.
import { waNumber } from './logic.js?v=202612161621';

let loading = null;
function loadJsPdf() {
  if (globalThis.jspdf?.jsPDF) return Promise.resolve(globalThis.jspdf.jsPDF);
  if (!loading) loading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('./vendor/jspdf-2.5.2.umd.min.js', import.meta.url).href;
    s.onload = () => globalThis.jspdf?.jsPDF ? resolve(globalThis.jspdf.jsPDF) : reject(new Error('PDF library did not load'));
    s.onerror = () => { loading = null; reject(new Error('Could not load the PDF library. Check the connection and try again')); };
    document.head.append(s);
  });
  return loading;
}

const NAVY = [20, 24, 43], GOLD = [200, 150, 62], GREY = [107, 112, 136], LINE = [230, 225, 214];
const num = (n, dp = 2) => {
  const v = Number(n) || 0, s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return v < 0 ? `-${s}` : s;
};
const dmy = d => { if (!d) return ''; const x = new Date(String(d).length <= 10 ? `${d}T12:00:00Z` : d); return x.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Dubai' }); };

// The salon logo set in Setup (a PNG data URL), with its size so it can be drawn without stretching. Null if none.
async function currentLogo() {
  try {
    const { logoUrl } = await import('./store.js?v=202612161621');
    const url = logoUrl(); if (!url || typeof Image === 'undefined') return null;
    return await new Promise(res => { const im = new Image(); im.onload = () => res({ data: url, w: im.naturalWidth, h: im.naturalHeight }); im.onerror = () => res(null); im.src = url; });
  } catch { return null; }
}

export async function buildInvoicePdf(inv, JsPDF, logo) {
  const Pdf = JsPDF || await loadJsPdf();
  const d = inv.data, credit = inv.kind === 'credit_note';
  const doc = new Pdf({ unit: 'mm', format: 'a4', orientation: 'portrait' });
  const W = 210, H = 297, M = 18, R = W - M;
  const seller = d.seller || {}, bill = d.bill_to || {};
  const set = (c) => doc.setTextColor(...c), fill = (c) => doc.setFillColor(...c), draw = (c) => doc.setDrawColor(...c);
  const text = (t, x, y, o) => doc.text(String(t ?? ''), x, y, o);
  let page = 1;

  function header() {
    draw(GOLD); doc.setLineWidth(0.9);
    // logo block
    if (logo && logo.w && logo.h) {
      const maxW = 46, maxH = 17, k = Math.min(maxW / logo.w, maxH / logo.h), w = logo.w * k, hh = logo.h * k;
      try { doc.addImage(logo.data, 'PNG', M, 15 + (maxH - hh) / 2, w, hh); } catch { logo = null; }
    }
    if (!logo || !logo.w) {
      fill(NAVY); doc.roundedRect(M, 16, 15, 15, 2.5, 2.5, 'F');
      const mono = (seller.name || 'PC').split(/\s+/).filter(w => w.length > 1).map(w => w[0]).join('').slice(0, 2).toUpperCase() || 'PC';
      doc.setFont('helvetica', 'bold'); doc.setFontSize(13); set(GOLD); text(mono, M + 7.5, 25.6, { align: 'center' });
    }
    set(NAVY); doc.setFontSize(12); text(seller.name || '', M, 38);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); set(GREY);
    const addr = doc.splitTextToSize(seller.address || '', 85); text(addr, M, 43);
    text(`TRN ${seller.trn || ''}`, M, 43 + addr.length * 4);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(credit ? 18 : 22); set(NAVY); text(credit ? 'TAX CREDIT NOTE' : 'TAX INVOICE', R, 24, { align: 'right' });
    doc.setFontSize(9);
    const rows = credit
      ? [[`Credit note no.`, inv.number], ['Date of issue', dmy(d.issue_date)], ['Original invoice no.', d.original_number], ['Original invoice date', dmy(d.original_date)], ['Job card', d.job_ref]]
      : [[`Invoice no.`, inv.number], ['Date of issue', dmy(d.issue_date)], ['Date of supply', dmy(d.supply_date)], ['Job card', d.job_ref]];
    let y = 31;
    for (const [k, v] of rows) { doc.setFont('helvetica', 'normal'); set(GREY); text(k, R - 78, y, { align: "left" }); doc.setFont('helvetica', 'bold'); set(NAVY); text(v, R, y, { align: 'right' }); y += 4.6; }
    draw(GOLD); doc.setLineWidth(0.9); doc.line(M, 56, R, 56);
  }
  function footer(p, total) {
    draw(LINE); doc.setLineWidth(0.3); doc.line(M, H - 16, R, H - 16);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(8); set(GREY);
    text(`Computer-generated ${credit ? 'tax credit note' : 'tax invoice'}. No signature required.`, M, H - 11);
    text(`${inv.number}  ·  Page ${p} of ${total}`, R, H - 11, { align: 'right' });
  }

  header();
  let y = 65;
  // bill to
  doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); set(GREY); text(credit ? 'CREDITED TO' : 'BILLED TO', M, y);
  doc.setFontSize(11); set(NAVY); y += 5.5; text(bill.name || d.customer || '', M, y);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); set(GREY);
  if (bill.company && bill.name !== bill.company) { y += 4.6; text(bill.company, M, y); }
  if (bill.trn) { y += 4.6; text(`Customer TRN ${bill.trn}`, M, y); }
  if (credit && d.reason) { doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); set(GREY); text('REASON', W / 2 + 10, 65); doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); set(NAVY); text(doc.splitTextToSize(d.reason, R - W / 2 - 10), W / 2 + 10, 70.5); }
  y = Math.max(y + 10, 88);

  // table
  const cols = [{ k: 'description', t: 'Description', x: M, w: 60, a: 'left' }, { k: 'qty', t: 'Qty', w: 10, a: 'right' }, { k: 'unit_price', t: 'Unit price', w: 20, a: 'right' },
    { k: 'discount', t: 'Discount', w: 18, a: 'right' }, { k: 'taxable', t: 'Taxable', w: 20, a: 'right' }, { k: 'vat_rate', t: 'VAT %', w: 12, a: 'right' }, { k: 'vat', t: 'VAT', w: 16, a: 'right' }, { k: 'total', t: 'Total', w: 18, a: 'right' }];
  let cx = M; cols.forEach(c => { c.x = cx; cx += c.w; });
  const cell = (c, t, yy) => text(t, c.a === 'right' ? c.x + c.w - 1.5 : c.x + 1.5, yy, { align: c.a });
  function thead() {
    fill(NAVY); doc.rect(M, y - 4.8, R - M, 7, 'F'); doc.setFont('helvetica', 'bold'); doc.setFontSize(8); set([255, 255, 255]);
    cols.forEach(c => cell(c, c.t, y)); y += 6;
  }
  thead();
  const rowsData = d.lines || [];
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
  for (const l of rowsData) {
    const desc = doc.splitTextToSize(String(l.description), cols[0].w - 3), h = Math.max(1, desc.length) * 4.3 + 3;
    if (y + h > H - 70 && y > 120) { doc.addPage(); page++; header(); y = 66; thead(); doc.setFont('helvetica', 'normal'); doc.setFontSize(9); }
    set(NAVY); text(desc, cols[0].x + 1.5, y);
    cell(cols[1], num(l.qty, 0), y); cell(cols[2], num(l.unit_price), y); cell(cols[3], num(l.discount), y); cell(cols[4], num(l.taxable), y);
    cell(cols[5], `${num(Number(l.vat_rate) * 100, 0)}%`, y); cell(cols[6], num(l.vat), y); cell(cols[7], num(l.total), y);
    y += h - 2.2; draw(LINE); doc.setLineWidth(0.25); doc.line(M, y, R, y); y += 4.6;
  }
  // totals
  const t = d.totals || {};
  if (y > H - 85) { doc.addPage(); page++; header(); y = 66; }
  y += 3;
  const tx = R - 70, line = (k, v, bold, big) => { doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(big ? 12 : 9.5); set(bold ? NAVY : GREY); text(k, tx, y); set(NAVY); text(v, R, y, { align: 'right' }); y += big ? 7 : 5.4; };
  line('Subtotal', num(t.subtotal)); if (Number(t.discount)) line('Discount', num(-Number(t.discount)));
  line('Total taxable amount', num(t.taxable)); line(`VAT ${num(Number(d.vat_rate) * 100, 0)}%`, num(t.vat));
  draw(NAVY); doc.setLineWidth(0.5); doc.line(tx, y - 3.2, R, y - 3.2); y += 1.2;
  line('Total (AED)', num(t.total), true, true);
  // payments (invoices only)
  if (!credit && (d.payments || []).length) {
    y += 4; doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); set(GREY); text('PAYMENT RECEIVED', M, y); y += 5; doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); set(NAVY);
    let paid = 0; for (const p of d.payments) { text(p.method, M, y); text(num(p.amount), M + 45, y, { align: 'right' }); paid += Number(p.amount); y += 4.8; }
    doc.setFont('helvetica', 'bold'); text('Paid in full', M, y); text(num(paid), M + 45, y, { align: 'right' }); y += 6;
  }
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); set(GREY); text(credit ? 'This credit note adjusts the invoice referenced above.' : 'Thank you for visiting us.', M, Math.max(y + 6, 0));
  const total = doc.getNumberOfPages(); for (let p = 1; p <= total; p++) { doc.setPage(p); footer(p, total); }
  return doc;
}

export async function invoicePdfBlob(inv, JsPDF, logo) { return (await buildInvoicePdf(inv, JsPDF, logo === undefined ? await currentLogo() : logo)).output('blob'); }
const fileName = inv => `${inv.number}.pdf`;

function saveBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
export async function downloadInvoice(inv) { saveBlob(await invoicePdfBlob(inv), fileName(inv)); }
// Print: open the A4 PDF in the browser's viewer, which prints it at the right size
export async function printInvoice(inv) {
  const blob = await invoicePdfBlob(inv), url = URL.createObjectURL(blob);
  const w = window.open(url, '_blank');
  if (!w) saveBlob(blob, fileName(inv));      // pop-up blocked: download instead
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}
// WhatsApp: phone = share sheet with the PDF attached; computer = download the PDF and open the customer's chat to attach it
export async function shareInvoice(inv, phone) {
  const blob = await invoicePdfBlob(inv), file = new File([blob], fileName(inv), { type: 'application/pdf' });
  const msg = `${inv.kind === 'credit_note' ? 'Credit note' : 'Invoice'} ${inv.number}`;
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], text: msg }); return 'shared'; } catch (e) { if (e.name === 'AbortError') return 'cancelled'; }
  }
  saveBlob(blob, fileName(inv));
  const n = phone ? waNumber(phone) : '';
  window.open(`https://wa.me/${n}?text=${encodeURIComponent(msg)}`, '_blank');
  return 'downloaded';
}

export const canShareFiles = () => { try { return !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'a.pdf', { type: 'application/pdf' })] })); } catch { return false; } };
