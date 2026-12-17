import { state, auditList, lastBackup } from '../store.js?v=202612170835';
import { h, errMsg, setKids, pager, pageSlice } from '../ui.js?v=202612170835';
import { fmtDateTime } from '../logic.js?v=202612170835';

const AREAS = [[null, 'All'], ['setup', 'Setup & prices'], ['staff', 'Staff'], ['customers', 'Customers'], ['close', 'Day close'], ['jobs', 'Jobs'], ['system', 'System']];
const nice = k => ({ price_is: 'Salon price', price_hs: 'Home price', duration_mins: 'Minutes', daily_quota: 'Daily quota', daily_target: 'Daily target', reception_pct: 'Reception %', rate: 'Rate', active: 'Active', salon_name: 'Salon name', vat_rate: 'VAT', discount_cap: 'Discount cap', first_name: 'First name', last_name: 'Last name', phone: 'Phone', phone_norm: 'Phone (digits)' }[k] || k.replace(/_/g, ' '));

function describe(r) {
  const d = r.detail || {};
  const bits = [];
  if (r.action.startsWith('update ') || r.action.startsWith('insert ') || r.action.startsWith('delete ')) {
    const [op, ...t] = r.action.split(' ');
    const table = t.join(' ').replace(/_/g, ' ');
    bits.push(h('strong', {}, `${op === 'insert' ? 'Added' : op === 'delete' ? 'Removed' : 'Changed'} ${table}: ${d.item || ''}`));
    const ch = Object.entries(d.changes || {});
    if (ch.length) bits.push(h('div', { class: 'muted small' }, ch.map(([k, [a, b]]) => `${nice(k)}: ${a === '' ? '' : a + ' → '}${b}`).join(' · ')));
  } else {
    bits.push(h('strong', {}, `${r.action[0].toUpperCase()}${r.action.slice(1)}${d.item ? ': ' + d.item : ''}`));
    const extra = Object.entries(d).filter(([k]) => k !== 'item').map(([k, v]) => `${nice(k)}: ${v ?? '—'}`).join(' · ');
    if (extra) bits.push(h('div', { class: 'muted small' }, extra));
  }
  return bits;
}

export async function mount(root) {
  const S = { area: null, page: 1, size: 25 };
  const pills = h('div', { class: 'range', 'data-phone-pick': '1', style: 'margin-bottom:1rem' });
  const body = h('div', {});
  async function load() {
    pills.replaceChildren(...AREAS.map(([k, l]) => h('button', { class: `seg${S.area === k ? ' active' : ''}`, type: 'button', onclick: () => { S.area = k; S.page = 1; load(); } }, l)));
    try {
      const rows = await auditList(S.area, 300);
      const shown = pageSlice(rows, S);
      setKids(body, rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
        h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Who'), h('th', {}, 'What'))),
        h('tbody', {}, shown.map(r => h('tr', {}, h('td', { class: 'nowrap' }, fmtDateTime(r.at)), h('td', {}, r.actor_name || '—'), h('td', {}, ...describe(r))))))) : h('p', { class: 'hint' }, 'Nothing recorded here yet.'));
      const pg = pager(rows.length, S, () => { load(); }); if (pg) body.append(pg);
    } catch (e) { setKids(body, h('p', { class: 'hint error' }, errMsg(e))); }
  }
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Audit log'), h('p', { class: 'hint' }, 'Who changed what, and when. The log cannot be edited or deleted from the app.'), pills, body);
  void state; void lastBackup;
  await load();
  return { refresh: load };
}
