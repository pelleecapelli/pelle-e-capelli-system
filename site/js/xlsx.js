// Excel workbooks with real tables (filters, frozen header, number formats, totals). Built in the browser with ExcelJS (loaded on first use).
import { salonName } from './store.js?v=202612161043';

const LIB = 'https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js';
let libPromise = null;
function loadLib() {
  if (window.ExcelJS) return Promise.resolve(window.ExcelJS);
  if (!libPromise) libPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = LIB; s.async = true;
    s.onload = () => (window.ExcelJS ? resolve(window.ExcelJS) : reject(new Error('Excel library did not load')));
    s.onerror = () => { libPromise = null; reject(new Error('Could not load the Excel library — check the internet connection and try again')); };
    document.head.appendChild(s);
  });
  return libPromise;
}

const NAVY = 'FF1B2A4A', GOLD = 'FFC9A24B', GREY = 'FF6B7385', BAND = 'FFF4F6FB';
const FMT = { m: '#,##0.00', n: '#,##0', p: '0.0%', d: 'd mmm yyyy' };
const colName = n => { let s = ''; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const safeSheet = (name, used) => {
  let base = String(name || 'Sheet').replace(/[\\/?*\[\]:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 28) || 'Sheet', n = base, i = 2;
  while (used.has(n.toLowerCase())) n = base.slice(0, 26) + ' ' + i++;
  used.add(n.toLowerCase()); return n;
};
const asDate = v => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || '')); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null; };
function cellValue(type, v) {
  if (v === null || v === undefined || v === '') return null;
  if (type === 'm' || type === 'n') return Number(v);
  if (type === 'p') return Number(v) / 100;
  if (type === 'd') return asDate(v) || String(v);
  return String(v);
}

// spec: { fileName, title, subtitle, kpis:[{l,v,cur?}], note, summary:true, tables:[{ sheet, title, cols:[[name,type]], rows, foot }] }
export async function buildXlsx(spec) {
  const ExcelJS = await loadLib();
  const wb = new ExcelJS.Workbook(); wb.creator = salonName(); wb.created = new Date();
  const used = new Set(), head = (ws, t, sub) => {
    ws.getCell('A1').value = salonName(); ws.getCell('A1').font = { size: 16, bold: true, color: { argb: NAVY } };
    ws.getCell('A2').value = t; ws.getCell('A2').font = { size: 12, bold: true, color: { argb: GOLD } };
    ws.getCell('A3').value = sub || ''; ws.getCell('A3').font = { color: { argb: GREY } };
    ws.views = [{ showGridLines: false }];
  };
  const tables = spec.tables || [];
  if (spec.summary !== false) {
    const ws = wb.addWorksheet(safeSheet('Summary', used)); head(ws, spec.title, spec.subtitle);
    ws.getColumn(1).width = 36; ws.getColumn(2).width = 24;
    let r = 5;
    for (const k of spec.kpis || []) {
      ws.getCell(r, 1).value = k.l; ws.getCell(r, 1).font = { color: { argb: GREY } };
      const c = ws.getCell(r, 2); c.value = typeof k.cur === 'number' ? k.cur : k.v; c.font = { bold: true, size: 13, color: { argb: NAVY } }; c.alignment = { horizontal: 'right' };
      if (typeof k.cur === 'number') c.numFmt = /AED/.test(k.v || '') ? '"AED" #,##0.00' : '#,##0';
      r++;
    }
    if (tables.length) { r++; ws.getCell(r, 1).value = 'Sheets in this workbook'; ws.getCell(r++, 1).font = { bold: true, color: { argb: NAVY } }; }
    tables.forEach(t => { ws.getCell(r++, 1).value = t.title; });
    if (spec.note) { r++; ws.getCell(r, 1).value = spec.note; ws.getCell(r, 1).font = { italic: true, color: { argb: GREY } }; }
  }
  const tnames = new Set();
  tables.forEach((t, ti) => {
    const ws = wb.addWorksheet(safeSheet(t.sheet || t.title, used)); head(ws, t.title, spec.subtitle);
    const cols = t.cols, hasFoot = !!(t.foot && t.rows.length), top = 5;
    cols.forEach((c, i) => { ws.getColumn(i + 1).width = Math.max(12, Math.min(34, (c[2] || (['m', 'n', 'p'].includes(c[1]) ? 14 : c[1] === 'd' ? 14 : 20)))); });
    if (!t.rows.length) { ws.getCell(top, 1).value = t.empty || 'No data for this period.'; ws.getCell(top, 1).font = { italic: true, color: { argb: GREY } }; return; }
    let name = 'T' + (ti + 1) + '_' + String(t.sheet || t.title).replace(/[^A-Za-z0-9]/g, ''); name = name.slice(0, 40); while (tnames.has(name.toLowerCase())) name += 'x'; tnames.add(name.toLowerCase());
    // the total row sits directly under the table (not inside it): keeps the table definition plain so Excel opens it without repairs
    ws.addTable({ name, ref: 'A' + top, headerRow: true, totalsRow: false, style: { theme: 'TableStyleLight1', showRowStripes: false },
      columns: cols.map(c => ({ name: c[0], filterButton: true })),
      rows: t.rows.map(r => r.map((v, i) => cellValue(cols[i][1], v))) });
    cols.forEach((c, i) => {
      const hc = ws.getCell(top, i + 1); hc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; hc.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      hc.alignment = { horizontal: ['m', 'n', 'p'].includes(c[1]) ? 'right' : 'left', vertical: 'center', wrapText: true };
    });
    t.rows.forEach((row, ri) => {
      const r = top + 1 + ri;
      cols.forEach((c, i) => {
        const cell = ws.getCell(r, i + 1), v = row[i];
        if (FMT[c[1]]) cell.numFmt = FMT[c[1]];
        if (ri % 2 === 1) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BAND } };
        if (typeof v === 'string' && v.includes('\n')) cell.alignment = { wrapText: true, vertical: 'top' };
        else if (/[\n]/.test(String(v ?? ''))) cell.alignment = { wrapText: true, vertical: 'top' };
      });
    });
    if (hasFoot) {
      const fr = top + 1 + t.rows.length, first = top + 1, last = top + t.rows.length;
      cols.forEach((c, i) => {
        const cell = ws.getCell(fr, i + 1); cell.font = { bold: true }; cell.border = { top: { style: 'medium', color: { argb: NAVY } } };
        if (i === 0) { cell.value = 'Total'; return; }
        if (['m', 'n'].includes(c[1]) && typeof t.foot[i] === 'number') { cell.value = { formula: `SUBTOTAL(109,${colName(i)}${first}:${colName(i)}${last})`, result: t.foot[i] }; cell.numFmt = FMT[c[1]]; }
        else if (c[1] === 'p' && typeof t.foot[i] === 'number') { cell.value = t.foot[i] / 100; cell.numFmt = FMT.p; }
      });
    }
    ws.views = [{ showGridLines: false, state: 'frozen', ySplit: top }];
  });
  return wb;
}

export async function downloadXlsx(spec) {
  const wb = await buildXlsx(spec);
  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = String(spec.fileName || 'report').replace(/[&#'"\\/:*?<>|]/g, '') + '.xlsx';
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

// Reads the first sheet (or the one called `sheetName`) of an uploaded .xlsx into rows of plain values.
export async function readXlsx(file, sheetName) {
  const X = await loadLib();
  const wb = new X.Workbook(); await wb.xlsx.load(await file.arrayBuffer());
  const ws = (sheetName && wb.getWorksheet(sheetName)) || wb.worksheets[0];
  if (!ws) throw new Error('The file has no sheets');
  const plain = v => {
    if (v && typeof v === 'object') { if ('result' in v) return plain(v.result); if (v.richText) return v.richText.map(x => x.text).join(''); if ('text' in v) return v.text; if (v instanceof Date) return v.toISOString().slice(0, 10); }
    return v ?? '';
  };
  const out = [];
  ws.eachRow({ includeEmpty: false }, row => { const a = Array.from({ length: row.cellCount }, (_, i) => plain(row.getCell(i + 1).value)); a.rn = row.number; out.push(a); });
  return out;
}

// A plain one-sheet workbook with the header on row 1 and the data right below it (the layout Import Excel reads back).
// lists: {columnNumber: '"A,B"'} adds a drop-down to that column.
export async function downloadSheet({ fileName, sheet, cols, rows, lists = {} }) {
  const X = await loadLib(); const wb = new X.Workbook(); const ws = wb.addWorksheet(sheet, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = cols.map(([header, width]) => ({ header, width }));
  const head = ws.getRow(1); head.font = { bold: true, color: { argb: 'FFFFFFFF' } }; head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1B2A5C' } }; head.alignment = { vertical: 'middle' }; head.height = 22;
  rows.forEach(r => ws.addRow(r.map(v => v ?? null)));
  const last = Math.max(ws.rowCount, 2) + 100;
  cols.forEach(([h], i) => { const c = ws.getColumn(i + 1); if (/price/i.test(h)) c.numFmt = '#,##0.00'; });
  for (const [col, list] of Object.entries(lists)) for (let r = 2; r <= last; r++) ws.getCell(r, +col).dataValidation = { type: 'list', allowBlank: true, formulae: [list] };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  const buf = await wb.xlsx.writeBuffer(); const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = String(fileName).replace(/[&#'"\\/:*?<>|]/g, '') + '.xlsx';
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
