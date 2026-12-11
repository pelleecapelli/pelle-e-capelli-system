import { state, fetchBookings, isFrontDesk, techName, worksOn } from '../store.js?v=202612111958';
import { h, toast, errMsg } from '../ui.js?v=202612111958';
import {
  todayKey, addDays, startOfWeek, dayRange, fmtDay, timeKey, minutesOf, minutesToTime, weekdayOf,
  layoutLanes, dateKey, WEEKDAYS,
} from '../logic.js?v=202612111958';

const PPM = 1.5; // pixels per minute (45px per half hour)

export async function mount(root) {
  const front = isFrontDesk();
  const S = { mode: 'day', date: todayKey(), tech: front ? 'all' : state.profile.technician_id, showInactive: false, bookings: [] };
  const grid = h('div', { class: 'cal-wrap' });

  async function load() {
    try {
      let from, to;
      if (S.mode === 'day') [from, to] = dayRange(S.date);
      else { const ws = startOfWeek(S.date); from = dayRange(ws)[0]; to = dayRange(addDays(ws, 6))[1]; }
      S.bookings = await fetchBookings({ from, to, technicianId: S.tech !== 'all' ? S.tech : undefined });
      draw();
    } catch (e) { toast(errMsg(e), 'error'); }
  }

  function go(n) { S.date = addDays(S.date, n * (S.mode === 'day' ? 1 : 7)); syncControls(); load(); }

  // ---- controls ----
  const dateInput = h('input', { type: 'date', 'aria-label': 'Date', onchange: () => { if (dateInput.value) { S.date = dateInput.value; syncControls(); load(); } } });
  const label = h('div', { class: 'cal-label' });
  const modeBtns = ['day', 'week'].map(m => h('button', { class: 'seg', onclick: () => { S.mode = m; syncControls(); load(); } }, m === 'day' ? 'Day' : 'Week'));
  const techSel = h('select', { 'aria-label': 'Technician filter', onchange: () => { S.tech = techSel.value; load(); } },
    h('option', { value: 'all' }, 'All technicians'),
    ...state.technicians.filter(t => t.active).map(t => h('option', { value: t.id }, t.name)));
  techSel.value = S.tech;
  const inactiveChk = h('input', { type: 'checkbox', onchange: () => { S.showInactive = inactiveChk.checked; draw(); } });

  function syncControls() {
    dateInput.value = S.date;
    modeBtns.forEach((b, i) => b.classList.toggle('active', (i === 0) === (S.mode === 'day')));
    label.textContent = S.mode === 'day'
      ? fmtDay(S.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
      : `${fmtDay(startOfWeek(S.date), { day: 'numeric', month: 'short' })} – ${fmtDay(addDays(startOfWeek(S.date), 6), { day: 'numeric', month: 'short', year: 'numeric' })}`;
  }

  // ---- drawing ----
  function draw() {
    const open = minutesOf(state.settings.open_time), close = minutesOf(state.settings.close_time);
    const height = (close - open) * PPM;
    const closedDays = state.settings.closed_weekdays || [];

    // columns
    let cols;
    if (S.mode === 'day') {
      const wd = weekdayOf(S.date);
      cols = state.technicians
        .filter(t => t.active && (S.tech === 'all' || t.id === S.tech))
        .map(t => { const on = worksOn(t.id, S.date); return { key: t.id, title: t.name, sub: on ? '' : 'Off today', off: !on, date: S.date, tech: t.id, match: b => (b.booking_lines || []).some(l => l.technician_id === t.id && l.status === 'active') }; });
    } else {
      const ws = startOfWeek(S.date);
      cols = Array.from({ length: 7 }, (_, i) => {
        const d = addDays(ws, i);
        return { key: d, title: fmtDay(d, { weekday: 'short' }), sub: fmtDay(d, { day: 'numeric', month: 'short' }), off: closedDays.includes(weekdayOf(d)), date: d, today: d === todayKey(), match: b => dateKey(new Date(b.start_at)) === d };
      });
    }
    const visible = S.bookings.filter(b => S.showInactive || !['Cancelled', 'No Show'].includes(b.status));

    const gutter = h('div', { class: 'cal-gutter', style: `height:${height}px` },
      ...Array.from({ length: Math.floor((close - open) / 60) + 1 }, (_, i) => {
        const m = open + i * 60;
        return m <= close ? h('div', { class: 'cal-hour', style: `top:${(m - open) * PPM}px` }, minutesToTime(m)) : null;
      }));

    const bodyCols = cols.map(col => {
      const items = layoutLanes(visible.filter(col.match).map(b => ({
        b, start: new Date(b.start_at).getTime(), end: new Date(b.end_at).getTime(),
      })));
      const colEl = h('div', {
        class: `cal-col${col.off ? ' off' : ''}`,
        style: `height:${height}px;background-size:100% ${30 * PPM}px`,
        onclick: e => {
          if (e.target !== colEl || !front) return;
          const mins = open + Math.floor(e.offsetY / PPM / state.settings.slot_minutes) * state.settings.slot_minutes;
          state.prefill = { date: col.date, time: minutesToTime(mins), techId: S.mode === 'day' ? col.key : null };
          location.hash = '#/booking';
        },
      }, items.map(it => {
        const b = it.b;
        const mine = col.tech ? (b.booking_lines || []).filter(l => l.technician_id === col.tech && l.status === 'active') : [];
        const bs = mine.length ? new Date(Math.min(...mine.map(l => +new Date(l.start_at)))) : new Date(b.start_at);
        const be = mine.length ? new Date(Math.max(...mine.map(l => +new Date(l.end_at)))) : new Date(b.end_at);
        const sm = minutesOf(timeKey(bs)), em = minutesOf(timeKey(be));
        const top = (sm - open) * PPM, hgt = Math.max((em - sm) * PPM - 2, 20);
        const w = 100 / it.lanes;
        const services = (b.booking_lines || []).filter(s => s.status === 'active' && (!col.tech || s.technician_id === col.tech)).map(s => s.name).join(', ');
        return h('button', {
          class: `cal-block st-${b.status.toLowerCase().replace(/\s+/g, '-')}`,
          style: `top:${top}px;height:${hgt}px;left:calc(${it.lane * w}% + 2px);width:calc(${w}% - 4px)`,
          title: `${b.ref} · ${b.customer_name} · ${services}`,
          onclick: () => { location.hash = front ? `#/jobcards/${b.id}` : `#/myday/${dateKey(new Date(b.start_at))}`; },
        },
        h('strong', {}, `${timeKey(bs)}–${timeKey(be)}`),
        h('span', {}, b.customer_name),
        b.location === 'HS' ? h('em', {}, '🏠 Home') : null,
        h('small', {}, services));
      }));
      return colEl;
    });

    const style = `--cols:${cols.length}`;
    grid.replaceChildren(
      h('div', { class: 'cal-head', style },
        h('div', { class: 'cal-corner' }),
        ...cols.map(c => h('div', { class: `cal-colhead${c.off ? ' off' : ''}${c.today ? ' today' : ''}` }, h('strong', {}, c.title), c.sub ? h('small', {}, c.sub) : null))),
      h('div', { class: 'cal-body', style }, gutter, ...bodyCols));
    if (!cols.length) grid.replaceChildren(h('p', { class: 'hint' }, 'No technicians to show.'));
  }

  root.replaceChildren(
    h('div', { class: 'cal-toolbar' },
      h('h2', { class: 'view-title' }, 'Calendar'),
      h('div', { class: 'row gap wrap' },
        h('button', { class: 'btn', onclick: () => go(-1), 'aria-label': 'Previous' }, '‹'),
        h('button', { class: 'btn', onclick: () => { S.date = todayKey(); syncControls(); load(); } }, 'Today'),
        h('button', { class: 'btn', onclick: () => go(1), 'aria-label': 'Next' }, '›'),
        dateInput, label,
        h('div', { class: 'segmented' }, modeBtns),
        front ? techSel : null,
        h('label', { class: 'check' }, inactiveChk, ' Show cancelled'))),
    h('div', { class: 'legend' },
      ...['Confirmed', 'Arrived', 'In Progress', 'Service Done', 'Completed'].map(s => h('span', { class: `badge st-${s.toLowerCase().replace(/\s+/g, '-')}` }, s)),
      front ? h('span', { class: 'muted' }, 'Click an empty slot to start a booking · click a booking to open its job card') : null),
    grid);

  syncControls();
  await load();
  return { refresh: load };
}
