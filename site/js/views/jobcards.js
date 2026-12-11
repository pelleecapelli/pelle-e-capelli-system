import { state, fetchBookings, fetchBooking, searchBookings, setStatus, techName } from '../store.js?v=202612111811';
import { h, toast, errMsg, money, confirmDialog, statusBadge, openModal, debounce } from '../ui.js?v=202612111811';
import { todayKey, addDays, dayRange, fmtDay, fmtDateTime, timeKey, dateKey, round2 } from '../logic.js?v=202612111811';

// Stage A: bookings list + booking detail with the status flow. The full job card (payments, discounts, completion) is Stage B.
export async function mount(root, { arg } = {}) {
  return arg ? detail(root, arg) : list(root);
}

async function list(root) {
  const S = { date: todayKey(), term: '', rows: [] };
  const box = h('div', { class: 'stack' });
  const label = h('strong', {});
  async function load() {
    try {
      if (S.term.length >= 2) S.rows = await searchBookings(S.term);
      else { const [f, t] = dayRange(S.date); S.rows = await fetchBookings({ from: f, to: t }); }
      draw();
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  function draw() {
    label.textContent = S.term.length >= 2 ? 'Search results' : fmtDay(S.date, { weekday: 'long', day: 'numeric', month: 'long' });
    box.replaceChildren(...(S.rows.length ? S.rows.map(b => h('a', { class: 'card job', href: `#/jobcards/${b.id}` },
      h('div', { class: 'row gap spread' }, h('strong', {}, `${timeKey(new Date(b.start_at))} · ${b.customer_name}`), statusBadge(b.status)),
      h('div', { class: 'muted' }, `${b.ref} · ${b.location === 'HS' ? 'Home service' : 'In salon'} · ${[...new Set((b.booking_lines || []).map(l => techName(l.technician_id)))].join(', ')}`),
      h('div', {}, (b.booking_lines || []).filter(l => l.status === 'active').map(l => l.name).join(', '))))
      : [h('p', { class: 'hint' }, 'No bookings.')]));
  }
  const go = n => { S.date = addDays(S.date, n); S.term = ''; search.value = ''; load(); };
  const search = h('input', { type: 'search', placeholder: 'Search reference or name…', oninput: debounce(() => { S.term = search.value.trim(); load(); }, 300) });
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Job cards'),
    h('div', { class: 'row gap wrap' }, h('button', { class: 'btn', onclick: () => go(-1) }, '‹'), h('button', { class: 'btn', onclick: () => { S.date = todayKey(); load(); } }, 'Today'), h('button', { class: 'btn', onclick: () => go(1) }, '›'), label, search), box);
  await load();
  return { refresh: load };
}

async function detail(root, id) {
  const box = h('div', { class: 'stack' });
  async function load() {
    try { draw(await fetchBooking(id)); } catch (e) { box.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); }
  }
  async function act(fn, msg) { try { await fn(); if (msg) toast(msg, 'success'); await load(); } catch (e) { toast(errMsg(e), 'error'); } }

  function cancelDialog(b, status) {
    const reason = h('input', { type: 'text', placeholder: status === 'Cancelled' ? 'Reason (required)' : 'Optional note' });
    openModal(status === 'Cancelled' ? 'Cancel booking' : 'Mark as no-show', h('div', { class: 'stack' }, h('p', {}, `${b.customer_name} · ${fmtDateTime(b.start_at)}`), reason),
      [{ label: status === 'Cancelled' ? 'Cancel booking' : 'Mark no-show', class: 'danger', onClick: async close => {
        if (status === 'Cancelled' && !reason.value.trim()) { toast('Give a reason', 'error'); return; }
        await setStatus(b.id, status, reason.value.trim() || null); close(); toast(`Booking ${status.toLowerCase()}`, 'success'); load();
      } }]);
  }

  function draw(b) {
    const front = ['reception', 'manager'].includes(state.profile.role);
    const lines = (b.booking_lines || []).sort((x, y) => new Date(x.start_at) - new Date(y.start_at));
    const active = lines.filter(l => l.status === 'active');
    const sub = round2(active.reduce((a, l) => a + l.price * l.qty, 0));
    const vat = round2(sub * b.vat_rate);
    const btn = (label, cls, fn) => h('button', { class: `btn ${cls}`, onclick: fn }, label);
    const actions = [];
    if (front) {
      if (b.status === 'Confirmed') {
        actions.push(btn('Edit booking', '', () => { location.hash = `#/booking/${b.id}`; }));
        if (b.location === 'IS') actions.push(btn('Customer arrived', 'primary', async () => {
          if (await confirmDialog(`Mark ${b.customer_name} as arrived? The technician will be able to start the service.`, 'Yes, arrived')) act(() => setStatus(b.id, 'Arrived'), 'Marked as arrived');
        }));
        actions.push(btn('Cancel', 'danger-ghost', () => cancelDialog(b, 'Cancelled')), btn('No-show', 'danger-ghost', () => cancelDialog(b, 'No Show')));
      } else if (b.status === 'Arrived') {
        actions.push(btn('Undo arrived', '', () => act(() => setStatus(b.id, 'Confirmed'), 'Arrival undone')), btn('Cancel', 'danger-ghost', () => cancelDialog(b, 'Cancelled')));
      }
    }
    root.replaceChildren(h('div', { class: 'row gap' }, h('a', { class: 'btn', href: '#/jobcards' }, '‹ Job cards')),
      h('div', { class: `card job st-${b.status.toLowerCase().replace(/\s+/g, '-')}` },
        h('div', { class: 'row gap spread' }, h('h2', { class: 'view-title' }, `${b.ref} · ${b.customer_name}`), statusBadge(b.status)),
        h('p', { class: 'muted' }, `${fmtDateTime(b.start_at)} – ${timeKey(new Date(b.end_at))} · ${b.location === 'HS' ? 'Home service' : 'In salon'}${b.customers?.phone ? ` · ${b.customers.phone}` : ''}`),
        b.location === 'HS' ? h('p', {}, `🏠 ${b.addr_building}, ${b.addr_unit} · contact ${b.addr_contact || b.customers?.phone || '—'}`) : null,
        b.notes ? h('p', {}, `Note: ${b.notes}`) : null,
        h('table', { class: 'tbl line-tbl' },
          h('thead', {}, h('tr', {}, ['Service', 'Technician', 'Time', 'Price'].map(t => h('th', {}, t)))),
          h('tbody', {}, lines.map(l => h('tr', { style: l.status === 'cancelled' ? 'text-decoration:line-through;color:#888' : '' },
            h('td', {}, `${l.name}${l.qty > 1 ? ` ×${l.qty}` : ''}${l.combo_code ? ` (${l.combo_code})` : ''}`), h('td', {}, techName(l.technician_id)),
            h('td', {}, `${timeKey(new Date(l.start_at))}–${timeKey(new Date(l.end_at))}`), h('td', {}, money(l.status === 'cancelled' ? 0 : l.price * l.qty)))))),
        h('p', {}, `Subtotal ${money(sub)} · VAT ${money(vat)} · `, h('strong', {}, `Total ${money(round2(sub + vat))}`)),
        actions.length ? h('div', { class: 'job-actions' }, actions) : null,
        h('p', { class: 'hint' }, 'Payments, discounts and completing the job card arrive in the next build stage.')));
  }
  root.replaceChildren(box);
  await load();
  return { refresh: load };
}
