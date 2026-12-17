import { state, fetchBookings, reassignLine, techName, absentBookings } from './store.js?v=202612170826';
import { h, toast, errMsg, openModal, setKids } from './ui.js?v=202612170826';
import { fmtDay, timeKey, dateKey, dayRange } from './logic.js?v=202612170826';

// Bookings whose technician is absent: shown on the Roster and counted on the Dashboard. Reassign offers only technicians who are free.
const absenceOn = (techId, date) => (state.overrides || []).find(o => o.technician_id === techId && o.work_date === date && o.working === false);

export async function reassignFreeDialog(line, booking, onDone) {
  const day = dateKey(new Date(line.start_at)), [f, t] = dayRange(day);
  const a = +new Date(line.start_at), z = +new Date(line.end_at);
  const list = h('div', { class: 'tp-list' }, h('p', { class: 'hint' }, 'Looking for free technicians…'));
  const why = absenceOn(line.technician_id, day);
  const reason = h('input', { type: 'text', value: `${techName(line.technician_id)} is absent${why?.absence_type ? ` (${why.absence_type})` : ''}`, maxlength: 200, 'aria-label': 'Reason' });
  const close = openModal(`Reassign ${line.name}`, h('div', { class: 'stack' },
    h('p', {}, `${fmtDay(day, { weekday: 'short', day: 'numeric', month: 'short' })} · ${timeKey(new Date(a))}–${timeKey(new Date(z))} · ${booking.customer_name}. Now: ${techName(line.technician_id)} (absent).`),
    list, h('label', { class: 'field' }, h('span', {}, 'Reason (recorded in the audit log)'), reason)));
  try {
    const bs = await fetchBookings({ from: f, to: t });
    const busy = id => bs.some(b => ['Confirmed', 'Arrived', 'In Progress'].includes(b.status) && (b.booking_lines || []).some(l => l.technician_id === id && l.status === 'active' && l.id !== line.id && +new Date(l.start_at) < z && +new Date(l.end_at) > a));
    const free = state.technicians.filter(x => x.active && x.id !== line.technician_id && state.techServices.get(x.id)?.has(line.service_id)
      && (booking.location === 'IS' || x.does_home) && (state.overrides || []).every(o => !(o.technician_id === x.id && o.work_date === day && o.working === false)) && !busy(x.id)
      && (((state.overrides || []).find(o => o.technician_id === x.id && o.work_date === day)?.working) ?? (x.working_days || []).includes(new Date(day + 'T12:00:00Z').getUTCDay())));
    setKids(list, ...(free.length ? free.map(x => h('button', { type: 'button', class: 'tp-row', onclick: async ev => {
      ev.currentTarget.disabled = true;
      try { await reassignLine(line.id, x.id, reason.value.trim() || 'Technician absent'); toast(`Moved to ${x.name}`, 'success'); close(); onDone?.(); }
      catch (e) { toast(errMsg(e), 'error'); ev.currentTarget.disabled = false; }
    } }, h('span', {}, x.name), h('span', { class: 'small muted' }, `free ${timeKey(new Date(a))}–${timeKey(new Date(z))}`)))
      : [h('p', { class: 'hint error' }, 'No technician who offers this service is free at that time. Move the booking to another time from the Calendar, or ask the customer.')]));
  } catch (e) { setKids(list, h('p', { class: 'hint error' }, errMsg(e))); }
}

// the red "needs attention" list
export function attentionBox(items, onDone) {
  if (!items.length) return null;
  const n = items.reduce((s, i) => s + i.lines.length, 0);
  return h('div', { class: 'warn-box abs-box' }, h('strong', {}, `${items.length} booking${items.length > 1 ? 's' : ''} with a technician who is absent`),
    h('p', { class: 'hint' }, 'Reassign each to a free technician, or move it from the Calendar. Anything you leave here keeps showing until it is fixed.'),
    ...items.flatMap(({ booking: b, lines }) => lines.map(l => h('div', { class: 'abs-row' },
      h('span', {}, h('strong', {}, `${fmtDay(dateKey(new Date(l.start_at)), { weekday: 'short', day: 'numeric', month: 'short' })} ${timeKey(new Date(l.start_at))}`), ` · ${b.customer_name} · ${l.name} · `, h('em', {}, techName(l.technician_id))),
      h('button', { type: 'button', class: 'btn small', onclick: () => reassignFreeDialog(l, b, onDone) }, 'Reassign')))), n > 12 ? null : null);
}

export async function loadAttention() { try { return await absentBookings(); } catch { return []; } }
