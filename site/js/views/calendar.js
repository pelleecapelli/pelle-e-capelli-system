import { state, fetchBookings, isFrontDesk, techName, worksOn, lineAbsent } from '../store.js?v=202612161837';
import { icon } from '../icons.js?v=202612161837';
import { h, toast, errMsg, money, statusBadge, setKids, debounce } from '../ui.js?v=202612161837';
import {
  todayKey, addDays, startOfWeek, dayRange, fmtDay, timeKey, minutesOf, minutesToTime, weekdayOf,
  layoutLanes, dateKey, WEEKDAYS, jobTotals,
} from '../logic.js?v=202612161837';

const PPM = 1.5; // pixels per minute (45px per half hour)

export async function mount(root) {
  const front = isFrontDesk();
  const S = { mode: 'day', date: todayKey(), tech: front ? 'all' : state.profile.technician_id, showInactive: false, bookings: [], view: (() => { try { return sessionStorage.getItem('calView') === 'list' ? 'list' : 'calendar'; } catch { return 'calendar'; } })(), term: '', filter: 'All' };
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
  function draw() { syncView(); return S.view === 'list' ? drawList() : drawCal(); }

  function drawCal() {
    let open = minutesOf(state.settings.open_time), close = minutesOf(state.settings.close_time);
    // bookings outside opening hours (early starts, late finishes) stretch the grid so they are never cut off
    for (const b of S.bookings) {
      if (!S.showInactive && ['Cancelled', 'No Show'].includes(b.status)) continue;
      const lines = (b.booking_lines || []).filter(l => l.status === 'active');
      const starts = [b.start_at, ...lines.map(l => l.start_at)].map(x => minutesOf(timeKey(new Date(x)))), ends = [b.end_at, ...lines.map(l => l.end_at)].map(x => minutesOf(timeKey(new Date(x))));
      open = Math.min(open, Math.floor(Math.min(...starts) / 60) * 60); close = Math.max(close, Math.ceil(Math.max(...ends) / 60) * 60);
    }
    const height = (close - open) * PPM;
    const closedDays = state.settings.closed_weekdays || [];

    // columns
    let cols;
    if (S.mode === 'day') {
      const wd = weekdayOf(S.date);
      cols = state.technicians
        .filter(t => t.active && (S.tech === 'all' || t.id === S.tech))
        .map(t => { const on = worksOn(t.id, S.date); return { key: t.id, title: t.name, sub: on ? '' : ((state.overrides || []).find(x => x.technician_id === t.id && x.work_date === S.date)?.absence_type || 'Off today'), off: !on, date: S.date, tech: t.id, match: b => (b.booking_lines || []).some(l => l.technician_id === t.id && l.status === 'active') }; });
    } else {
      const ws = startOfWeek(S.date);
      cols = Array.from({ length: 7 }, (_, i) => {
        const d = addDays(ws, i);
        return { key: d, title: fmtDay(d, { weekday: 'short' }), sub: fmtDay(d, { day: 'numeric', month: 'short' }), off: closedDays.includes(weekdayOf(d)), date: d, today: d === todayKey(), match: b => dateKey(new Date(b.start_at)) === d };
      });
    }
    const visible = S.bookings.filter(b => S.showInactive || !['Cancelled', 'No Show'].includes(b.status));
    // a booking that belongs to no column shown (technician inactive, or no technician on its lines) gets an "Other" column so it never goes missing
    if (S.mode === 'day' && S.tech === 'all') {
      const lost = visible.filter(b => dateKey(new Date(b.start_at)) === S.date && !cols.some(c => c.match(b)));
      if (lost.length) cols.push({ key: 'other', title: 'Other', sub: 'No technician column', off: false, date: S.date, match: b => lost.includes(b) });
    }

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
        const top = (sm - open) * PPM, hgt = Math.max((em - sm) * PPM - 2, 24), tiny = hgt < 44;
        const w = 100 / it.lanes;
        const services = (b.booking_lines || []).filter(s => s.status === 'active' && (!col.tech || s.technician_id === col.tech)).map(s => s.name).join(', ');
        const absent = (b.booking_lines || []).some(l => lineAbsent(l) && (!col.tech || l.technician_id === col.tech)) && ['Confirmed', 'Arrived', 'In Progress'].includes(b.status);
        return h('button', {
          class: `cal-block st-${b.status.toLowerCase().replace(/\s+/g, '-')}${tiny ? ' tiny' : ''}${absent ? ' abs-ev' : ''}`,
          style: `top:${top}px;height:${hgt}px;left:calc(${it.lane * w}% + 2px);width:calc(${w}% - 4px)`,
          title: `${absent ? 'Technician absent. ' : ''}${b.ref} · ${b.customer_name} · ${services}`,
          onclick: () => { location.hash = front ? `#/jobcards/${b.id}` : `#/myday/${dateKey(new Date(b.start_at))}`; },
        },
        h('strong', {}, `${timeKey(bs)}–${timeKey(be)}`),
        h('span', {}, b.customer_name),
        absent ? h('em', { class: 'abs-tag' }, '⚠ Technician absent') : null,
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

  // ---- list view: every booking in the range with its reference ----
  const stKey = st => st.toLowerCase().replace(/\s+/g, '-');
  const listBox = h('div', { class: 'cal-list' });
  const chipsBox = h('div', { class: 'jc-chips' });
  const countLbl = h('span', { class: 'muted' });
  const search = h('input', { type: 'search', placeholder: front ? 'Search ref, name or mobile' : 'Search ref or name', 'aria-label': 'Search', oninput: debounce(() => { S.term = search.value.trim().toLowerCase(); drawList(); }, 150) });
  function drawList() {
    const base = S.bookings.filter(b => S.showInactive || !['Cancelled', 'No Show'].includes(b.status));
    const term = S.term, digits = term.replace(/\D/g, '');
    const hit = b => !term || [b.ref, b.customer_name].some(x => (x || '').toLowerCase().includes(term)) || (digits.length >= 3 && (b.customers?.phone || '').replace(/\D/g, '').includes(digits));
    const found = base.filter(hit);
    const order = ['Confirmed', 'Arrived', 'In Progress', 'Service Done', 'Completed', 'Cancelled', 'No Show'];
    const counts = {}; found.forEach(b => { counts[b.status] = (counts[b.status] || 0) + 1; });
    const opts = ['All', ...order.filter(o => counts[o])];
    if (!opts.includes(S.filter)) S.filter = 'All';
    setKids(chipsBox, opts.map(o => h('button', { class: `jc-chip${S.filter === o ? ' on' : ''}`, type: 'button', onclick: () => { S.filter = o; drawList(); } }, o, h('span', {}, String(o === 'All' ? found.length : counts[o])))));
    const shown = found.filter(b => S.filter === 'All' || b.status === S.filter);
    countLbl.textContent = `${shown.length} booking${shown.length === 1 ? '' : 's'}`;
    const cols = ['Ref', 'Time', 'Customer', ...(front ? ['Mobile'] : []), 'Services', 'Technician', 'Type', 'Status', ...(front ? ['Total'] : [])];
    const row = b => {
      const lines = (b.booking_lines || []).filter(l => l.status === 'active');
      const mine = !front ? lines.filter(l => l.technician_id === state.profile.technician_id) : lines;
      const techs = [...new Set(lines.map(l => techName(l.technician_id)))].join(', ');
      let total = null; try { total = jobTotals(b, b.booking_lines || []).total; } catch { /* blank */ }
      const open = () => { location.hash = front ? `#/jobcards/${b.id}` : `#/myday/${dateKey(new Date(b.start_at))}`; };
      return h('tr', { class: `cal-lrow st-${stKey(b.status)}`, tabindex: 0, onclick: open, onkeydown: e => { if (e.key === 'Enter') open(); } },
        h('td', { 'data-l': 'Ref' }, h('strong', {}, b.ref)), h('td', { 'data-l': 'Time' }, timeKey(new Date(b.start_at))),
        h('td', { 'data-l': 'Customer' }, b.customer_name),
        front ? h('td', { 'data-l': 'Mobile' }, b.customers?.phone || '—') : null,
        h('td', { 'data-l': 'Services', class: 'svc' }, (mine.length ? mine : lines).map(l => l.name).join(', ') || '—'),
        h('td', { 'data-l': 'Technician' }, techs || '—'), h('td', { 'data-l': 'Type' }, b.location === 'HS' ? 'Home' : 'Salon'),
        h('td', { 'data-l': 'Status' }, statusBadge(b.status)),
        front ? h('td', { class: 'num', 'data-l': 'Total' }, total != null && lines.length && ['Completed', 'Service Done', 'In Progress', 'Arrived'].includes(b.status) ? money(total) : '—') : null);
    };
    let body = [];
    if (S.mode === 'week') {
      let last = null;
      for (const b of shown) { const d = dateKey(new Date(b.start_at)); if (d !== last) { last = d; body.push(h('tr', { class: 'dayhd' }, h('td', { colspan: cols.length }, h('strong', {}, fmtDay(d, { weekday: 'long', day: 'numeric', month: 'long' }))))); } body.push(row(b)); }
    } else body = shown.map(row);
    setKids(listBox, shown.length
      ? h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl clickable cal-ltbl' }, h('thead', {}, h('tr', {}, cols.map((c, i) => h('th', { class: c === 'Total' ? 'num' : '' }, c)))), h('tbody', {}, body)))
      : h('div', { class: 'jc-empty' }, S.bookings.length ? 'No bookings match.' : `No bookings for this ${S.mode}.`));
  }

  const viewBtns = ['calendar', 'list'].map(v => h('button', { class: 'seg', type: 'button', onclick: () => { S.view = v; try { sessionStorage.setItem('calView', v); } catch { /* ignore */ } draw(); } }, h('span', { class: 'seg-txt' }, v === 'calendar' ? 'Calendar' : 'List'), h('span', { class: 'seg-ico' }, icon(v === 'calendar' ? 'calendar' : 'list'))));
  const legend = h('div', { class: 'legend' },
      ...['Confirmed', 'Arrived', 'In Progress', 'Service Done', 'Completed'].map(s => h('span', { class: `badge st-${s.toLowerCase().replace(/\s+/g, '-')}` }, s)),
      front ? h('span', { class: 'muted' }, 'Click an empty slot to start a booking · click a booking to open its job card') : null);
  const listBar = h('div', { class: 'row gap wrap cal-listbar' }, search, chipsBox, countLbl);
  function syncView() {
    viewBtns.forEach((b, i) => b.classList.toggle('active', (i === 0) === (S.view === 'calendar')));
    legend.style.display = S.view === 'calendar' ? '' : 'none'; grid.style.display = S.view === 'calendar' ? '' : 'none';
    listBar.style.display = S.view === 'list' ? '' : 'none'; listBox.style.display = S.view === 'list' ? '' : 'none';
  }

  root.replaceChildren(
    h('div', { class: 'cal-toolbar' },
      h('h2', { class: 'view-title' }, 'Calendar'),
      h('div', { class: 'row gap wrap' },
        h('div', { class: 'cal-navrow' },
          h('div', { class: 'segmented cal-viewseg' }, viewBtns),
          h('button', { class: 'btn', onclick: () => go(-1), 'aria-label': 'Previous' }, '‹'),
          h('button', { class: 'btn', onclick: () => { S.date = todayKey(); syncControls(); load(); } }, 'Today'),
          h('button', { class: 'btn', onclick: () => go(1), 'aria-label': 'Next' }, '›'),
          dateInput),
        h('div', { class: 'cal-daterow' }, label, h('div', { class: 'segmented cal-modeseg' }, modeBtns)),
        h('div', { class: 'cal-filterrow' }, front ? techSel : null,
          h('label', { class: 'check' }, inactiveChk, ' Show cancelled')))),
    legend, listBar, listBox,
    grid);

  syncControls();
  await load();
  return { refresh: load };
}
