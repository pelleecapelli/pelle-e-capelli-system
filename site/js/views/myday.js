import { state, fetchBookings, setStatus, techName, addLine, technicianJobSummary, customerFlagForBooking, addBookingNote, fetchBookingNotes } from '../store.js?v=202612112115';
import { pickService } from '../picker.js?v=202612112115';
import { h, toast, errMsg, openModal, confirmDialog, statusBadge, money, flagBanner, setKids } from '../ui.js?v=202612112115';
import { todayKey, dateKey, addDays, dayRange, timeKey, fmtDay, fmtDateTime } from '../logic.js?v=202612112115';

// "Service done": an optional note to reception first (e.g. which extras were done, or the price when it is not fixed)
function finishDialog(b, onDone) {
  const note = h('textarea', { rows: 5, maxlength: 1000, placeholder: 'e.g. Also did nail art on both hands, customer agreed. Or: starting-price service, final price should be …', 'aria-label': 'Note to reception' });
  openModal('Service done', h('div', { class: 'stack' },
    h('p', {}, h('strong', {}, b.customer_name)),
    h('label', { class: 'field' }, h('span', {}, 'Note to reception (optional)'), note),
    h('p', { class: 'hint' }, 'Tell reception about extras you did, a price that is not fixed, or anything else they need before they complete the job card.')),
    [{ label: 'Service done', class: 'primary', onClick: async close => {
      try {
        if (note.value.trim()) await addBookingNote(b.id, note.value.trim());
        await setStatus(b.id, 'Service Done');
        toast('Service done. Reception will complete the job card', 'success'); close(); onDone();
      } catch (e) { toast(errMsg(e), 'error'); }
    } }]);
}

// Technician's phone-friendly view of their own day (extras reporting arrives in Stage B)
export async function mount(root, { arg } = {}) {
  if ((arg || '').startsWith('job-')) return summary(root, arg.slice(4));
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
          h('a', { class: 'btn', href: `#/myday/job-${b.id}` }, 'Job summary'),
          ready ? h('button', { class: 'btn primary', onclick: async () => {
            if (await confirmDialog(b.location === 'HS' ? 'Start now? Confirm you have arrived at the customer.' : 'Start the service?', 'Start')) act(() => setStatus(b.id, 'In Progress'), 'Started');
          } }, 'Start') : null,
          b.status === 'In Progress' ? h('button', { class: 'btn primary', onclick: () => finishDialog(b, load) }, 'Service done') : null));
    }) : [h('p', { class: 'hint' }, 'Nothing booked for you on this day.')]));
  }
  const go = n => { S.date = addDays(S.date, n); load(); };
  root.replaceChildren(h('h2', { class: 'view-title' }, `My day · ${techName(me)}`),
    h('div', { class: 'row gap' }, h('button', { class: 'btn', onclick: () => go(-1) }, '‹'), h('button', { class: 'btn', onclick: () => { S.date = todayKey(); load(); } }, 'Today'), h('button', { class: 'btn', onclick: () => go(1) }, '›'), dateLabel), box);
  await load();
  return { refresh: load };
}

// Full-screen read-only summary: the technician can walk the customer through the services and the cost
async function summary(root, id) {
  const me = state.profile.technician_id;
  const box = h('div', { class: 'stack' });
  const back = h('a', { class: 'btn', href: '#/myday' }, '‹ My day');
  async function load() {
    try {
      const [sum, flag, notes] = await Promise.all([technicianJobSummary(id), customerFlagForBooking(id), fetchBookingNotes(id).catch(() => [])]);
      if (!sum) { setKids(box, h('p', { class: 'hint' }, 'This job is not available.')); return; }
      draw(sum, flag, notes || []);
    } catch (e) { setKids(box, h('p', { class: 'hint error' }, errMsg(e))); }
  }
  async function act(fn, msg) { try { await fn(); toast(msg, 'success'); await load(); } catch (e) { toast(errMsg(e), 'error'); } }
  function draw({ booking: b, lines, totals: t }, flag, notes) {
    const noteText = h('textarea', { rows: 3, maxlength: 1000, placeholder: 'e.g. Customer wants more time, or asked for another service…', 'aria-label': 'Note to reception' });
    const pendingAmt = lines.filter(l => l.confirmed === false).reduce((a, l) => a + Number(l.price) * l.qty, 0);
    const pending = lines.some(l => l.confirmed === false), unpriced = lines.some(l => l.confirmed !== false && l.price_confirmed === false);
    const ready = (b.location === 'IS' && b.status === 'Arrived') || (b.location === 'HS' && b.status === 'Confirmed');
    const when = `${fmtDay(timeKeyDate(b.start_at), { weekday: 'short', day: 'numeric', month: 'short' })} · ${timeKey(new Date(b.start_at))}–${timeKey(new Date(b.end_at))}`;
    setKids(box,
      h('div', { class: `card job st-${b.status.toLowerCase().replace(/\s+/g, '-')}` },
        h('div', { class: 'row gap spread' }, h('h2', { class: 'view-title' }, b.customer_name), statusBadge(b.status)),
        h('p', { class: 'muted' }, `${when} · ${b.location === 'HS' ? 'Home service' : 'In salon'}`),
        b.location === 'HS' ? h('p', {}, `🏠 ${b.addr_building}, ${b.addr_unit}${b.addr_contact ? ` · contact ${b.addr_contact}` : ''}`) : null,
        b.notes ? h('p', {}, `Note: ${b.notes}`) : null),
      flagBanner(flag),
      h('section', { class: 'card sum-card' }, h('h3', {}, 'Services'),
        h('div', { class: 'sum-lines' }, lines.map(l => {
          const waiting = l.confirmed === false, from = l.price_type === 'from' && l.price_confirmed === false;
          return h('div', { class: `sum-line${l.mine ? ' mine' : ''}${waiting ? ' waiting' : ''}` },
            h('div', { class: 'sum-main' }, h('strong', {}, `${l.name}${l.qty > 1 ? ` ×${l.qty}` : ''}`),
              h('div', { class: 'muted small' }, `${l.technician}${l.mine ? ' (you)' : ''} · ${timeKey(new Date(l.start_at))}–${timeKey(new Date(l.end_at))}${l.kind === 'additional' ? ' · extra' : ''}`),
              waiting ? h('div', { class: 'small flag' }, 'Waiting for reception to confirm. Not in the total yet') : null,
              !waiting && l.kind === 'additional' && l.reported_by === 'technician' && b.status !== 'Completed' ? h('div', { class: 'small flag' }, 'Added by you. Reception will review it') : null,
              from ? h('div', { class: 'small flag' }, 'Starting price. Reception sets the final price') : null),
            h('div', { class: 'sum-price' }, `${from ? 'from ' : ''}${money(Number(l.price) * l.qty)}`));
        }))),
      h('section', { class: 'card sum-card' }, h('h3', {}, 'Cost'),
        h('div', { class: 'sum-row' }, h('span', {}, 'Subtotal'), h('span', {}, money(t.subtotal))),
        Number(t.discount) > 0 ? h('div', { class: 'sum-row' }, h('span', {}, 'Discount'), h('span', {}, `− ${money(t.discount)}`)) : null,
        h('div', { class: 'sum-row' }, h('span', {}, `VAT ${+(Number(b.vat_rate) * 100).toFixed(2)}%`), h('span', {}, money(t.vat))),
        h('div', { class: 'sum-row total' }, h('span', {}, 'Total'), h('span', {}, money(t.total))),
        pendingAmt > 0 ? h('div', { class: 'sum-row pending' }, h('span', {}, 'Waiting for reception (with VAT)'), h('span', {}, `+ ${money(pendingAmt * (1 + Number(b.vat_rate)))}`)) : null,
        pending || unpriced ? h('p', { class: 'hint' }, 'The total can still change: some services are waiting for reception to confirm them or set the final price.') : null),
      h('section', { class: 'card sum-card' }, h('h3', {}, 'Note to reception'),
        notes.length ? h('div', { class: 'note-list' }, notes.map(n => h('div', { class: `note-item${n.resolved_at ? ' seen' : ''}` },
          h('div', {}, n.body), h('div', { class: 'muted small' }, `${n.author_name} · ${fmtDateTime(n.created_at)} · ${n.resolved_at ? 'Seen by reception' : 'Sent, not seen yet'}`)))) : h('p', { class: 'hint' }, 'Anything reception needs to know about this job: write it here.'),
        noteText, h('button', { class: 'btn primary', type: 'button', style: 'margin-top:.5rem;width:100%;min-height:46px', onclick: () => {
          if (!noteText.value.trim()) { toast('Write the note first', 'error'); return; }
          act(() => addBookingNote(b.id, noteText.value.trim()), 'Note sent to reception'); } }, 'Send note')),
      h('div', { class: 'sum-actions' },
        ready ? h('button', { class: 'btn primary', onclick: async () => { if (await confirmDialog(b.location === 'HS' ? 'Start now? Confirm you have arrived at the customer.' : 'Start the service?', 'Start')) act(() => setStatus(b.id, 'In Progress'), 'Started'); } }, 'Start') : null,
        b.status === 'In Progress' ? h('button', { class: 'btn', onclick: () => pickService({ loc: b.location, title: 'Report an extra service', filter: sv => state.techServices.get(me)?.has(sv.id),
          onPick: async sv => { try { await addLine(b.id, sv.id, 1, me); toast(`${sv.name} reported — reception will confirm it`, 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); } } }) }, '+ Extra service') : null,
        b.status === 'In Progress' ? h('button', { class: 'btn primary', onclick: () => finishDialog(b, load) }, 'Service done') : null));
  }
  root.replaceChildren(h('div', { class: 'row gap' }, back), box);
  await load();
  return { refresh: load };
}
const timeKeyDate = iso => dateKey(new Date(iso));
