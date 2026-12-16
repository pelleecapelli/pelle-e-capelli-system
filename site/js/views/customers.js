import { state, listCustomers, updateCustomer, fetchCustomerBookings, techName, mergeCustomers } from '../store.js?v=202612161810';
import { downloadXlsx } from '../xlsx.js?v=202612161810';
import { h, toast, errMsg, money, debounce, openModal, statusBadge, setKids, flagBanner, confirmDialog, pager, pageSlice } from '../ui.js?v=202612161810';
import { fmtDateTime, fmtDay, dateKey, phoneKey } from '../logic.js?v=202612161810';

export async function mount(root) {
  const S = { all: [], term: '', sort: 'recent', filter: 'All', page: 1, size: 25, key: '' };
  const isManager = state.profile?.role === 'manager';
  const kpiBox = h('div', { class: 'kpis' });
  const chipBox = h('div', { class: 'jc-chips' });
  const tableBox = h('div', { class: 'table-wrap' });
  const pagerBox = h('div', {});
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

  const DAY = 864e5, now = () => Date.now();
  const daysSince = iso => (iso ? (now() - new Date(iso).getTime()) / DAY : Infinity);
  const isRegular = c => (c.stats.visits || 0) >= 5;
  const isNew = c => daysSince(c.created_at) <= 30;
  const isLapsed = c => (c.stats.visits || 0) > 0 && daysSince(c.stats.last_visit) > 60;
  const FILTERS = { All: () => true, Regulars: isRegular, New: isNew, Lapsed: isLapsed, Blacklisted: c => c.blacklisted, 'Has notes': c => !!c.notes };

  function filtered() {
    const t = S.term.trim().toLowerCase(), tk = phoneKey(S.term);
    return S.all.filter(FILTERS[S.filter]).filter(c => !t || c.name.toLowerCase().includes(t) || (c.email || '').toLowerCase().includes(t) || (c.notes || '').toLowerCase().includes(t) || (tk.length >= 3 && (c.phone_norm.includes(tk) || (c.alts || []).some(a => a.phone_norm.includes(tk)))))
      .sort(sorters[S.sort]);
  }

  function tagsOf(c) {
    const t = [];
    if (c.blacklisted) t.push(h('span', { class: 'ctag red' }, 'Blacklisted'));
    if (isRegular(c)) t.push(h('span', { class: 'ctag green' }, 'Regular'));
    if (isNew(c)) t.push(h('span', { class: 'ctag blue' }, 'New'));
    if (isLapsed(c)) t.push(h('span', { class: 'ctag amber' }, '60+ days'));
    return t;
  }

  function draw() {
    const rows = filtered();
    const key = `${S.term}|${S.filter}|${S.sort}`; if (key !== S.key) { S.key = key; S.page = 1; }   // a new search, filter or sort starts at page 1
    const shown = pageSlice(rows, S);
    count.textContent = `${rows.length} of ${S.all.length} customers`;
    const kp = (n, l) => h('div', { class: 'kpi' }, h('strong', {}, String(n)), h('span', {}, l));
    setKids(kpiBox, kp(S.all.length, 'Customers'), kp(S.all.filter(isNew).length, 'New in the last 30 days'),
      kp(S.all.filter(c => daysSince(c.stats.last_visit) <= 30).length, 'Visited in the last 30 days'), kp(S.all.filter(isLapsed).length, 'Not seen in 60+ days'));
    setKids(chipBox, Object.keys(FILTERS).map(f => h('button', { class: `jc-chip${S.filter === f ? ' on' : ''}`, onclick: () => { S.filter = f; draw(); } }, f, h('span', {}, String(S.all.filter(FILTERS[f]).length)))));
    tableBox.replaceChildren(h('table', { class: 'tbl clickable' },
      h('thead', {}, h('tr', {}, ['Customer', 'Phone', 'Tags', 'Notes', 'Visits', 'Services requested', 'Services rendered', 'Total spent', 'Last visit'].map((t, i) => h('th', { class: (i >= 4 && i <= 7 ? 'num' : '') + (i === 3 ? ' notes-col' : '') }, t)))),
      h('tbody', {}, rows.length ? shown.map(c => h('tr', { class: c.blacklisted ? 'row-flag' : '', tabindex: 0, onclick: () => openCustomer(c), onkeydown: e => { if (e.key === 'Enter') openCustomer(c); } },
        h('td', {}, h('strong', {}, c.name), c.blacklisted && c.blacklist_reason ? h('div', { class: 'flag-reason' }, `Blacklisted: ${c.blacklist_reason}`) : null, c.notes ? h('div', { class: 'cust-note-m' }, c.notes) : null),
        h('td', { class: 'nowrap' }, c.phone),
        h('td', { class: 'tags' }, tagsOf(c)),
        h('td', { class: 'notes-col', title: c.notes || '' }, c.notes ? h('div', { class: 'notes-clamp' }, c.notes) : h('span', { class: 'muted' }, '—')),
        h('td', { class: 'num' }, c.stats.visits || 0),
        h('td', { class: 'num' }, c.stats.services_requested || 0),
        h('td', { class: 'num' }, c.stats.services_rendered || 0),
        h('td', { class: 'num' }, money(c.stats.total_spent || 0, 0)),
        h('td', { class: 'nowrap' }, c.stats.last_visit ? fmtDay(dateKey(new Date(c.stats.last_visit)), { day: 'numeric', month: 'short', year: 'numeric' }) : '—')))
        : h('tr', {}, h('td', { colspan: 9, class: 'muted' }, 'No customers found.')))));
    setKids(pagerBox, pager(rows.length, S, () => { draw(); tableBox.scrollIntoView({ block: 'start' }); }));
  }

  // Manager only: this customer is a duplicate. Find the one to keep by mobile number; bookings move there and this record is removed.
  function mergeDialog(c, closeParent) {
    const digits = v => String(v || '').replace(/\D/g, '');
    const term = h('input', { type: 'tel', placeholder: 'Mobile number of the customer to keep', inputmode: 'tel' });
    const results = h('div', { class: 'stack' }, h('p', { class: 'hint' }, 'Type at least 4 digits.'));
    const draw = () => {
      const t = digits(term.value);
      if (t.length < 4) { results.replaceChildren(h('p', { class: 'hint' }, 'Type at least 4 digits.')); return; }
      const found = S.all.filter(x => x.id !== c.id && (digits(x.phone).includes(t) || (x.alts || []).some(a => digits(a.phone).includes(t)))).slice(0, 8);
      results.replaceChildren(...(found.length ? found.map(k => h('button', { class: 'btn', type: 'button', style: 'text-align:left', onclick: async () => {
        if (!await confirmDialog(`Merge ${c.name} (${c.phone}) into ${k.name} (${k.phone})? All bookings move to ${k.name}, ${c.name} is removed, and the number ${c.phone} stays with ${k.name} (searching it finds ${k.name}). If ${c.name} is blacklisted, the flag moves too. This cannot be undone.`, 'Merge', true)) return;
        try { const n = await mergeCustomers(k.id, c.id); toast(`Merged. ${n} booking(s) moved`, 'success'); closeM(); closeParent(); load(); } catch (e) { toast(errMsg(e), 'error'); }
      } }, `${k.name} · ${k.phone} · ${k.stats?.visits || 0} visits`)) : [h('p', { class: 'hint' }, 'No other customer has that number.')]));
    };
    term.addEventListener('input', draw);
    const closeM = openModal(`Merge ${c.name} into another customer`, h('div', { class: 'stack' }, h('p', {}, `Use this when ${c.name} is a duplicate. Pick the customer to KEEP.`), term, results), []);
  }

  async function openCustomer(c) {
    const body = h('div', { class: 'stack' }, h('p', { class: 'hint' }, 'Loading history…'));
    const name = h('input', { type: 'text', value: c.name });
    const email = h('input', { type: 'email', value: c.email || '' });
    const notes = h('textarea', { rows: 3, placeholder: 'Allergies, preferences, VIP, etc.' }, c.notes || '');
    const history = h('div', { class: 'stack' });
    const flagOn = h('input', { type: 'checkbox', checked: !!c.blacklisted, disabled: !!c.blacklisted && !isManager });
    const flagWhy = h('textarea', { rows: 2, placeholder: 'Why? For example: repeatedly rude to staff', disabled: !!c.blacklisted && !isManager }, c.blacklist_reason || '');
    const flagBox = h('div', { class: 'stack' },
      h('label', { class: 'check' }, flagOn, h('span', {}, 'Blacklisted customer (warning shows whenever this number is found)')), flagWhy,
      c.blacklisted && !isManager ? h('p', { class: 'hint' }, 'Only the manager can remove this flag.') : null);
    setKids(body,
      flagBanner({ blacklisted: c.blacklisted, blacklist_reason: c.blacklist_reason }, { notes: false }),
      h('div', { class: 'grid2' },
        h('label', { class: 'field' }, h('span', {}, 'Name'), name),
        h('label', { class: 'field' }, h('span', {}, 'Email'), email)),
      (c.alts || []).length ? h('p', { class: 'hint' }, `Other numbers: ${c.alts.map(a => a.phone).join(', ')}`) : null,
      h('label', { class: 'field' }, h('span', {}, `Notes (${c.phone})`), notes),
      flagBox,
      isManager ? h('div', {}, h('button', { class: 'btn small', type: 'button', onclick: () => mergeDialog(c, () => closeCust()) }, 'This is a duplicate: merge into another customer…')) : null,
      history);
    const openCard = id => { closeCust(); location.hash = `#/jobcards/${id}`; };
    let closeCust = () => {};
    closeCust = openModal(c.name, body, [{
      label: 'Save changes', class: 'primary',
      onClick: async close => {
        if (!name.value.trim()) { toast('Name is required', 'error'); return; }
        if (flagOn.checked && !flagWhy.value.trim()) { toast('Give a reason for the blacklist flag', 'error'); return; }
        await updateCustomer(c.id, { first_name: name.value.trim().split(' ')[0], last_name: name.value.trim().split(' ').slice(1).join(' ') || null, email: email.value.trim() || null, notes: notes.value.trim() || null,
          ...((flagOn.checked !== !!c.blacklisted || (flagOn.checked && flagWhy.value.trim() !== (c.blacklist_reason || ''))) ? { blacklisted: flagOn.checked, blacklist_reason: flagOn.checked ? flagWhy.value.trim() : null } : {}) });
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
          h('tbody', {}, bookings.map(b => h('tr', { class: 'pick', tabindex: '0', title: 'Open the job card', onclick: () => openCard(b.id), onkeydown: e => { if (e.key === 'Enter') openCard(b.id); } },
            h('td', {}, fmtDateTime(b.start_at)),
            h('td', {}, (b.booking_lines || []).filter(l => l.status === 'active').map(l => (l.qty > 1 ? `${l.name} ×${l.qty}` : l.name) + (l.kind === 'additional' ? ' (extra)' : '')).join(', ')),
            h('td', {}, [...new Set((b.booking_lines || []).map(l => techName(l.technician_id)))].join(', ')),
            h('td', {}, statusBadge(b.status)))))) : h('p', { class: 'hint' }, 'No bookings yet.'));
    } catch (e) { history.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); }
  }

  const search = h('input', { type: 'search', placeholder: 'Search mobile number or name…', oninput: debounce(() => { S.term = search.value; draw(); }, 200) });
  const sort = h('select', { 'aria-label': 'Sort', onchange: () => { S.sort = sort.value; draw(); } },
    h('option', { value: 'recent' }, 'Most recent visit'), h('option', { value: 'visits' }, 'Most visits'),
    h('option', { value: 'spend' }, 'Highest spend'), h('option', { value: 'name' }, 'Name A–Z'));

  root.replaceChildren(
    h('div', { class: 'row between wrap page-head' },
      h('h2', { class: 'view-title' }, 'Customers'),
      h('button', { class: 'btn', onclick: async () => { try { const list = filtered(); await downloadXlsx({ fileName: `Customers ${dateKey(new Date())}`, title: 'Customers', subtitle: `${list.length} customer${list.length === 1 ? '' : 's'} · ${dateKey(new Date())}`, summary: false, tables: [{ sheet: 'Customers', title: 'Customers',
        cols: [['Name', '', 24], ['Phone'], ['Email', '', 26], ['Notes', '', 30], ['Visits', 'n'], ['Services requested', 'n'], ['Services rendered', 'n'], ['Total spent (AED)', 'm'], ['First visit', 'd'], ['Last visit', 'd'], ['Blacklisted'], ['Blacklist reason', '', 30]],
        rows: list.map(c => [c.name, c.phone, c.email, c.notes, c.stats.visits || 0, c.stats.services_requested || 0, c.stats.services_rendered || 0, c.stats.total_spent || 0, c.stats.first_visit || '', c.stats.last_visit || '', c.blacklisted ? 'Yes' : '', c.blacklist_reason || '']) }] }); } catch (e) { toast(errMsg(e), 'error'); } } }, 'Download Excel')),
    kpiBox, h('div', { class: 'row gap wrap cust-tools' }, search, sort, count), chipBox,
    tableBox, pagerBox);
  await load();
  return { refresh: load };
}
