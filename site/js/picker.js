import { state } from './store.js?v=202612112055';
import { h, openModal, money, setKids, priceCell, categoryChips, categoriesOf } from './ui.js?v=202612112055';
import { rankServices, priceFor } from './logic.js?v=202612112055';

// Type-ahead service chooser in a pop-up (top 5 matches). onPick(service) is called when a row is clicked.
export function pickService({ loc = 'IS', title = 'Add a service', onPick, filter = () => true }) {
  const input = h('input', { type: 'search', class: 'sticky-search', placeholder: 'Type a letter or code, e.g. M or NL-…', 'aria-label': 'Search services' });
  const list = h('div', {});
  const chips = h('div', {});
  let cat = 'All';
  const pool = () => state.services.filter(x => x.active && filter(x));
  let close;
  const draw = () => {
    setKids(chips, categoryChips(categoriesOf(pool()), cat, c => { cat = c; draw(); }));
    const LIM = cat === 'All' ? 5 : 200;
    const { shown, total } = rankServices(pool().filter(x => cat === 'All' || x.category === cat), input.value, LIM);
    setKids(list, shown.length ? h('div', {},
      h('table', { class: 'tbl pick-tbl' },
        h('thead', {}, h('tr', {}, ['Code', 'Service', 'Min', 'IS price', 'HS price'].map((t, i) => h('th', { class: i > 1 ? 'num' : '' }, t)))),
        h('tbody', {}, shown.map(s => {
          const na = priceFor(s, loc) == null;
          return h('tr', { class: `pick${na ? ' na' : ''}`, title: na ? `Not offered ${loc === 'HS' ? 'as a home service' : 'in the salon'}` : '', onclick: () => { if (!na) { close(); onPick(s); } } },
            h('td', { class: 'code' }, s.code), h('td', {}, s.name, h('div', { class: 'muted small' }, s.category)), h('td', { class: 'num' }, s.duration_mins),
            h('td', { class: 'num' }, priceCell(s, 'price_is')), h('td', { class: 'num' }, priceCell(s, 'price_hs')));
        }))),
      total > LIM ? h('p', { class: 'hint' }, `${total - LIM} more — keep typing to narrow it down.`) : null) : h('p', { class: 'hint' }, 'Nothing matches.'));
  };
  input.addEventListener('input', draw);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); list.querySelector('tr.pick:not(.na)')?.click(); } });
  close = openModal(title, h('div', { class: 'stack' }, input, chips, list), []);
  draw(); input.focus();
}
