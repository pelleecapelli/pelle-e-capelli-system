import { listCustomers, updateCustomer, fetchCustomerBookings, techName } from '../store.js?v=202612111851';
import { h, toast, errMsg, money, debounce, openModal, statusBadge, downloadCSV } from '../ui.js?v=202612111851';
import { fmtDateTime, fmtDay, dateKey, phoneKey } from '../logic.js?v=202612111851';

export async function mount(root) {
  const S = { all: [], term: '', sort: 'recent' };
  const tableBox = h('div', { class: 'table-wrap' });
  const count = h('span', { class: 'muted' });

  async function load() {
    try { S.all = await listCustomers(); draw(); } catch (e) { toast(errMsg(e), 'error'); }
  }

  const sorters = {
    recent: (a, b) => (b.stats.last_visit || '').localeCompare(a.stats.last_visit || ''),
    visits: (a, b) => (b.stats.visits || 0) - (a.stats.visits || 0),
    spend: (a, b) => (b.stats.total_spent || 0) - (a.stats.total_spent || 0),
    name: (a, b) => a.name.localeCompare(b.name),
  };

  function filtered() {
    const t = S.term.trim().toLowerCase(), tk = phoneKey(S.term);
    return S.all.filter(c => !t || c.name.toLowerCase().includes(t) || (c.email || '').toLowerCase().includes(t) || (tk.length >= 3 && c.phone_norm.includes(tk)))
      .sort(sorters[S.sort]);
  }

  function draw() {
    const rows = filtered();
    count.textContent = `${rows.length} of ${S.all.length} customers`;
    tableBox.replaceChildren(h('table', { class: 'tbl clickable' },
      h('thead', {}, h('tr', {}, ['Customer', 'Phone', 'Visits', 'Services requested', 'Services rendered', 'Total spent', 'Last visit'].map((t, i) => h('th', { class: i >= 2 && i <= 5 ? 'num' : '' }, t)))),
      h('tbody', {}, rows.length ? rows.map(c => h('tr', { tabindex: 0, onclick: () => openCustomer(c), onkeydown: e => { if (e.key === 'Enter') openCustomer(c); } },
        h('td', {}, h('strong', {}, c.name), c.notes ? h('span', { class: 'tag' }, 'note') : null),
        h('td', {}, c.phone),
        h('td', { class: 'num' }, c.stats.visits || 0),
        h('td', { class: 'num' }, c.stats.services_requested || 0),
        h('td', { class: 'num' }, c.stats.services_rendered || 0),
        h('td', { class: 'num' }, money(c.stats.total_spent || 0, 0)),
        h('td', {}, c.stats.last_visit ? fmtDay(dateKey(new Date(c.stats.last_visit)), { day: 'numeric', month: 'short', year: 'numeric' }) : '—')))
        : h('tr', {}, h('td', { colspan: 7, class: 'muted' }, 'No customers found.')))));
  }

  async function openCustomer(c) {
    const body = h('div', { class: 'stack' }, h('p', { class: 'hint' }, 'Loading history…'));
    const name = h('input', { type: 'text', value: c.name });
    const email = h('input', { type: 'email', value: c.email || '' });
    const notes = h('textarea', { rows: 3, placeholder: 'Allergies, preferences, VIP, etc.' }, c.notes || '');
    const history = h('div', { class: 'stack' });
    body.replaceChildren(
      h('div', { class: 'grid2' },
        h('label', { class: 'field' }, h('span', {}, 'Name'), name),
        h('label', { class: 'field' }, h('span', {}, 'Email'), email)),
      h('label', { class: 'field' }, h('span', {}, `Notes (${c.phone})`), notes),
      history);
    openModal(c.name, body, [{
      label: 'Save changes', class: 'primary',
      onClick: async close => {
        if (!name.value.trim()) { toast('Name is required', 'error'); return; }
        await updateCustomer(c.id, { first_name: name.value.trim().split(' ')[0], last_name: name.value.trim().split(' ').slice(1).join(' ') || null, email: email.value.trim() || null, notes: notes.value.trim() || null });
        toast('Customer updated', 'success'); close(); load();
      },
    }]);
    try {
      const bookings = await fetchCustomerBookings(c.id);
      const done = bookings.filter(b => b.status === 'Completed');
      const tally = (items, key) => { const m = new Map(); items.forEach(x => m.set(key(x), (m.get(key(x)) || 0) + (x.qty || 1))); return [...m].sort((a, b) => b[1] - a[1]); };
      const favSvc = tally(done.flatMap(b => (b.booking_lines || []).filter(l => l.status === 'active')), l => l.name).slice(0, 3);
      const favTech = tally(done.flatMap(b => (b.booking_lines || []).filter(l => l.status === 'active')), l => techName(l.technician_id))[0];
      history.replaceChildren(
        h('div', { class: 'facts' },
          h('div', { class: 'fact' }, h('span', { class: 'muted' }, 'Favourite services'), h('span', {}, favSvc.length ? favSvc.map(([n, q]) => `${n} (${q})`).join(', ') : '—')),
          h('div', { class: 'fact' }, h('span', { class: 'muted' }, 'Preferred technician'), h('span', {}, favTech ? `${favTech[0]} (${favTech[1]} visits)` : '—')),
          h('div', { class: 'fact' }, h('span', { class: 'muted' }, 'First visit'), h('span', {}, c.stats.first_visit ? fmtDateTime(c.stats.first_visit) : '—'))),
        h('h4', {}, 'Booking history'),
        bookings.length ? h('table', { class: 'tbl' },
          h('thead', {}, h('tr', {}, ['When', 'Services', 'Technician', 'Status'].map(t => h('th', {}, t)))),
          h('tbody', {}, bookings.map(b => h('tr', {},
            h('td', {}, fmtDateTime(b.start_at)),
            h('td', {}, (b.booking_lines || []).filter(l => l.status === 'active').map(l => (l.qty > 1 ? `${l.name} ×${l.qty}` : l.name) + (l.kind === 'additional' ? ' (extra)' : '')).join(', ')),
            h('td', {}, [...new Set((b.booking_lines || []).map(l => techName(l.technician_id)))].join(', ')),
            h('td', {}, statusBadge(b.status)))))) : h('p', { class: 'hint' }, 'No bookings yet.'));
    } catch (e) { history.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); }
  }

  const search = h('input', { type: 'search', placeholder: 'Search name, phone or email…', oninput: debounce(() => { S.term = search.value; draw(); }, 200) });
  const sort = h('select', { 'aria-label': 'Sort', onchange: () => { S.sort = sort.value; draw(); } },
    h('option', { value: 'recent' }, 'Most recent visit'), h('option', { value: 'visits' }, 'Most visits'),
    h('option', { value: 'spend' }, 'Highest spend'), h('option', { value: 'name' }, 'Name A–Z'));

  root.replaceChildren(
    h('div', { class: 'row between wrap' },
      h('h2', { class: 'view-title' }, 'Customers'),
      h('button', { class: 'btn', onclick: () => downloadCSV(`customers-${dateKey(new Date())}.csv`, [
        ['Name', 'Phone', 'Email', 'Notes', 'Visits', 'Services requested', 'Services rendered', 'Total spent (AED)', 'First visit', 'Last visit'],
        ...filtered().map(c => [c.name, c.phone, c.email, c.notes, c.stats.visits || 0, c.stats.services_requested || 0, c.stats.services_rendered || 0, c.stats.total_spent || 0, c.stats.first_visit || '', c.stats.last_visit || '']),
      ]) }, 'Export CSV')),
    h('div', { class: 'row gap wrap' }, search, sort, count),
    tableBox);
  await load();
  return { refresh: load };
}
