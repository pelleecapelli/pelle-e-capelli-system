import { state } from './store.js?v=202612111913';
import { h, openModal, money, setKids } from './ui.js?v=202612111913';
import { rankServices, priceFor } from './logic.js?v=202612111913';

// Type-ahead service chooser in a pop-up (top 5 matches). onPick(service) is called when a row is clicked.
export function pickService({ loc = 'IS', title = 'Add a service', onPick, filter = () => true }) {
  const input = h('input', { type: 'search', placeholder: 'Type a letter or code, e.g. M or NL-…', 'aria-label': 'Search services' });
  const list = h('div', {});
  let close;
  const draw = () => {
    const { shown, total } = rankServices(state.services.filter(s => s.active && filter(s)), input.value, 5);
    setKids(list, shown.length ? h('div', {},
      h('table', { class: 'tbl pick-tbl' },
        h('thead', {}, h('tr', {}, ['Code', 'Service', 'Min', 'IS price', 'HS price'].map((t, i) => h('th', { class: i > 1 ? 'num' : '' }, t)))),
        h('tbody', {}, shown.map(s => {
          const na = priceFor(s, loc) == null;
          return h('tr', { class: `pick${na ? ' na' : ''}`, title: na ? 'Not offered as a home service' : '', onclick: () => { if (!na) { close(); onPick(s); } } },
            h('td', { class: 'code' }, s.code), h('td', {}, s.name, h('div', { class: 'muted small' }, s.category)), h('td', { class: 'num' }, s.duration_mins),
            h('td', { class: 'num' }, (s.price_type === 'from' ? 'from ' : '') + money(s.price_is, 0)), h('td', { class: 'num' }, s.price_hs == null ? 'n/a' : (s.price_type === 'from' ? 'from ' : '') + money(s.price_hs, 0)));
        }))),
      total > 5 ? h('p', { class: 'hint' }, `${total - 5} more — keep typing to narrow it down.`) : null) : h('p', { class: 'hint' }, 'Nothing matches.'));
  };
  input.addEventListener('input', draw);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); list.querySelector('tr.pick:not(.na)')?.click(); } });
  close = openModal(title, h('div', { class: 'stack' }, input, list), []);
  draw(); input.focus();
}
