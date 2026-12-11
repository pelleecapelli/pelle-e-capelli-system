import { state, fetchBookings, setStatus, techName, addLine } from '../store.js?v=202612111851';
import { pickService } from '../picker.js?v=202612111851';
import { h, toast, errMsg, confirmDialog, statusBadge } from '../ui.js?v=202612111851';
import { todayKey, addDays, dayRange, timeKey, fmtDay } from '../logic.js?v=202612111851';

// Technician's phone-friendly view of their own day (extras reporting arrives in Stage B)
export async function mount(root, { arg } = {}) {
  const me = state.profile.technician_id;
  const S = { date: /^\d{4}-\d{2}-\d{2}$/.test(arg || '') ? arg : todayKey(), list: [] };
  const box = h('div', { class: 'stack' });
  const dateLabel = h('strong', {});
  async function load() {
    try {
      const [from, to] = dayRange(S.date);
      S.list = (await fetchBookings({ from, to, technicianId: me })).filter(b => !['Cancelled', 'No Show'].includes(b.status));
      draw();
    } catch (e) { toast(errMsg(e), 'error'); }
  }
  async function act(fn, msg) { try { await fn(); toast(msg, 'success'); await load(); } catch (e) { toast(errMsg(e), 'error'); } }

  function draw() {
    dateLabel.textContent = fmtDay(S.date, { weekday: 'long', day: 'numeric', month: 'long' });
    box.replaceChildren(...(S.list.length ? S.list.map(b => {
      const mine = (b.booking_lines || []).filter(l => l.technician_id === me && l.status === 'active');
      const ready = (b.location === 'IS' && b.status === 'Arrived') || (b.location === 'HS' && b.status === 'Confirmed');
      return h('div', { class: `card job st-${b.status.toLowerCase().replace(/\s+/g, '-')}` },
        h('div', { class: 'row gap spread' }, h('strong', {}, `${timeKey(new Date(Math.min(...mine.map(l => +new Date(l.start_at)))))} · ${b.customer_name}`), statusBadge(b.status)),
        h('div', {}, mine.map(l => l.name).join(', ')),
        b.location === 'HS' ? h('div', { class: 'muted' }, `🏠 ${b.addr_building}, ${b.addr_unit} · contact ${b.addr_contact || ''}`) : null,
        ...mine.filter(l => l.kind === 'additional').map(l => h('div', { class: 'muted small' }, `Extra: ${l.name}${l.qty > 1 ? ` ×${l.qty}` : ''} — ${l.confirmed ? 'confirmed by reception' : 'waiting for reception'}`)),
        b.status === 'Confirmed' && b.location === 'IS' ? h('p', { class: 'hint' }, 'Waiting for reception to mark the customer as arrived.') : null,
        h('div', { class: 'job-actions' },
          ready ? h('button', { class: 'btn primary', onclick: async () => {
            if (await confirmDialog(b.location === 'HS' ? 'Start now? Confirm you have arrived at the customer.' : 'Start the service?', 'Start')) act(() => setStatus(b.id, 'In Progress'), 'Started');
          } }, 'Start') : null,
          b.status === 'In Progress' ? h('button', { class: 'btn', onclick: () => pickService({ loc: b.location, title: 'Report an extra service',
            filter: sv => state.techServices.get(me)?.has(sv.id),
            onPick: async sv => { try { await addLine(b.id, sv.id, 1, me); toast(`${sv.name} reported — reception will confirm it`, 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); } } }) }, '+ Extra service') : null,
          b.status === 'In Progress' ? h('button', { class: 'btn primary', onclick: () => act(() => setStatus(b.id, 'Service Done'), 'Service done — reception will complete the job card') }, 'Service done') : null));
    }) : [h('p', { class: 'hint' }, 'Nothing booked for you on this day.')]));
  }
  const go = n => { S.date = addDays(S.date, n); load(); };
  root.replaceChildren(h('h2', { class: 'view-title' }, `My day · ${techName(me)}`),
    h('div', { class: 'row gap' }, h('button', { class: 'btn', onclick: () => go(-1) }, '‹'), h('button', { class: 'btn', onclick: () => { S.date = todayKey(); load(); } }, 'Today'), h('button', { class: 'btn', onclick: () => go(1) }, '›'), dateLabel), box);
  await load();
  return { refresh: load };
}
