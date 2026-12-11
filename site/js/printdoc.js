// Shared A4 landscape report layout (letterhead, key figures, tables, sign-off) used by the Reports page.
import { h } from './ui.js?v=202612112209';
import { CONFIG } from './config.js?v=202612112209';
import { salonName } from './store.js?v=202612112209';

export function printDoc({ title, subtitle, kpis = [], sections = [], note = '', fileName, signoff = false }) {
  const pr = document.getElementById('print-root');
  const stamp = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dubai', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const foot = `${salonName()} · ${title} · ${subtitle}`.replace(/["\\\\]/g, '');
  const tbl = s => h('table', { class: 'rp-tbl' + (s.rows.length < 25 ? ' keep' : '') },
    h('thead', {}, h('tr', {}, s.cols.map(c => h('th', { class: c.num ? 'n' : '' }, c.t)))),
    h('tbody', {}, s.rows.length ? s.rows.map(r => h('tr', {}, r.map((v, i) => h('td', { class: s.cols[i].num ? 'n' : '' }, v)))) : [h('tr', {}, h('td', { colspan: s.cols.length, class: 'rp-muted' }, 'No data'))]),
    s.foot ? h('tfoot', {}, h('tr', {}, s.foot.map((v, i) => h('td', { class: s.cols[i].num ? 'n' : '' }, v)))) : null);
  // sections flagged side:true sit next to each other; pageBreak:true starts a new page
  const layout = list => {
    const out = []; let row = null;
    for (const s of list) {
      const block = [h('h3', {}, s.title), tbl(s)];
      if (s.side) { if (!row) { row = h('div', { class: 'rp-two' }); out.push(s.pageBreak ? h('div', { class: 'rp-page2' }, row) : row); } row.append(h('div', {}, ...block)); continue; }
      row = null; out.push(s.pageBreak ? h('div', { class: 'rp-page2' }, ...block) : block);
    }
    return out;
  };
  const body = h('div', { class: 'rp-body' },
    h('div', { class: 'rp-hd' },
      h('div', { class: 'rp-brand' }, CONFIG.LOGO_URL ? h('img', { src: CONFIG.LOGO_URL, alt: '' }) : null, h('div', {}, h('div', { class: 'rp-nm' }, salonName()), h('div', { class: 'rp-sub' }, 'Abu Dhabi · United Arab Emirates'))),
      h('div', { class: 'rp-rt' }, h('div', { class: 'rp-tt' }, title), h('div', {}, subtitle))),
    h('div', { class: 'rp-st' }, h('span', {}, ''), h('span', {}, 'Generated ', h('b', {}, stamp))),
    kpis.length ? h('div', { class: 'rp-kp', style: `grid-template-columns:repeat(${Math.min(kpis.length, 4)},1fr)` }, kpis.map(k => h('div', {}, h('span', {}, k.l), h('strong', {}, k.v)))) : null,
    layout(sections),
    signoff ? h('div', { class: 'rp-sg' }, h('div', {}, 'Prepared by'), h('div', {}, 'Reviewed by (Manager)'), h('div', {}, 'Approved by (Owner)')) : null,
    note ? h('p', { class: 'rp-note' }, note) : null);
  pr.replaceChildren(h('table', { class: 'rp rp-wrap' }, h('thead', {}, h('tr', {}, h('td', { class: 'rp-top' }))), h('tbody', {}, h('tr', {}, h('td', { class: 'rp-side' }, body))), h('tfoot', {}, h('tr', {}, h('td', { class: 'rp-bot' })))));
  const pageCss = document.createElement('style');
  pageCss.textContent = `@page { size: A4 landscape; margin: 0 0 11mm; @bottom-left { content: "${foot}"; padding-left: 16mm; font: 7.5pt Arial, sans-serif; color: #8a91a3; } @bottom-right { content: "Page " counter(page) " of " counter(pages); padding-right: 16mm; font: 7.5pt Arial, sans-serif; color: #8a91a3; } }`;
  document.head.appendChild(pageCss);
  const oldTitle = document.title; document.title = fileName || title;
  window.addEventListener('afterprint', () => { pageCss.remove(); document.title = oldTitle; }, { once: true });
  window.print();
}
