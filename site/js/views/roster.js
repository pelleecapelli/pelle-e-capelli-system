import { state, fetchStaff, fetchOverrides, fetchBookings, setOverride, worksOn } from '../store.js?v=202612141531';
import { h, toast, errMsg, openModal, setKids } from '../ui.js?v=202612141531';
import { todayKey, addDays, weekdayOf, startOfWeek, fmtDay, dayRange, timeKey } from '../logic.js?v=202612141531';

// Roster: who works on which day. Click a cell to switch one day to Off (or Working) without touching the weekly pattern.
export async function mount(root) {
  const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
  const S = { week: startOfWeek(todayKey()), reception: [], closed: { t: ls.get('roster-t-closed') === '1', r: ls.get('roster-r-closed') === '1' } };
  const grid = h('div', { class: 'table-wrap' });
  const label = h('strong', {});
  const days = () => Array.from({ length: 7 }, (_, i) => addDays(S.week, i));

  async function load() {
    try {
      const [ov, staff] = await Promise.all([fetchOverrides(S.week, addDays(S.week, 6)), fetchStaff()]);
      // keep other weeks' overrides already cached; replace this week's
      const keep = (state.overrides || []).filter(o => o.work_date < S.week || o.work_date > addDays(S.week, 6));
      state.overrides = [...keep, ...ov];
      S.reception = staff.filter(p => p.role === 'reception' && p.active);
      draw();
    } catch (e) { toast(errMsg(e), 'error'); }
  }

  const ovFor = (kind, id, d) => (state.overrides || []).find(o => (kind === 't' ? o.technician_id : o.profile_id) === id && o.work_date === d);
  function status(kind, person, d) {
    const ov = ovFor(kind, person.id || person.user_id, d);
    const base = kind === 't' ? (person.active && (person.working_days || []).includes(weekdayOf(d))) : (person.working_days || []).includes(weekdayOf(d));
    return { on: ov ? ov.working : base, base, ov };
  }

  function draw() {
    const ds = days(), today = todayKey();
    label.textContent = `${fmtDay(ds[0], { day: 'numeric', month: 'short' })} – ${fmtDay(ds[6], { day: 'numeric', month: 'short', year: 'numeric' })}`;
    const head = h('tr', {}, h('th', {}, ''), ds.map(d => h('th', { class: `rs-day${d === today ? ' today' : ''}` }, fmtDay(d, { weekday: 'short' }), h('div', { class: 'rs-date' }, fmtDay(d, { day: 'numeric', month: 'short' })))));
    const cell = (kind, person, d) => {
      const st = status(kind, person, d);
      return h('td', { class: 'rs-cell' }, h('button', { type: 'button', class: `rs-btn ${st.on ? 'on' : 'off'}${st.ov ? ' changed' : ''}`, title: st.ov?.note || '', onclick: () => dialog(kind, person, d, st) },
        st.on ? 'Working' : 'Off', st.ov ? h('span', { class: 'rs-flag' }, st.ov.note ? st.ov.note : 'changed') : null));
    };
    const section = (title, kind, people, nameOf) => {
      if (!people.length) return [];
      const shut = S.closed[kind];
      const toggle = () => { S.closed[kind] = !S.closed[kind]; ls.set(`roster-${kind}-closed`, S.closed[kind] ? '1' : '0'); draw(); };
      const head = h('tr', { class: 'rs-sec' }, h('td', {}, h('button', { type: 'button', class: 'rs-tog', 'aria-expanded': String(!shut), onclick: toggle }, h('span', { class: 'rs-chev' }, shut ? '▸' : '▾'), ` ${title} `, h('span', { class: 'muted' }, `(${people.length})`))),
        ds.map(d => h('td', { class: 'rs-sum' }, shut ? `${people.filter(p => status(kind, p, d).on).length}/${people.length} working` : '')));
      return shut ? [head] : [head, ...people.map(p => h('tr', {}, h('td', { class: 'rs-name' }, nameOf(p)), ds.map(d => cell(kind, p, d))))];
    };
    setKids(grid, h('table', { class: 'tbl rs-tbl' }, h('thead', {}, head), h('tbody', {},
      section('Technicians', 't', state.technicians.filter(t => t.active), t => t.name),
      section('Reception', 'r', S.reception, p => p.full_name || p.email || 'Reception'))));
  }

  async function dialog(kind, person, d, st) {
    const name = kind === 't' ? person.name : (person.full_name || 'Reception');
    const choice = { v: st.ov ? (st.ov.working ? 'on' : 'off') : 'normal' };
    const note = h('input', { type: 'text', placeholder: 'Reason (optional), e.g. Sick leave', value: st.ov?.note || '' });
    const opt = (v, text) => { const r = h('input', { type: 'radio', name: 'rs', value: v, checked: choice.v === v, onchange: () => { choice.v = v; } }); return h('label', { class: 'check' }, r, h('span', {}, text)); };
    const clash = h('div', {});
    const body = h('div', { class: 'stack' }, h('p', { class: 'muted' }, `${fmtDay(d, { weekday: 'long', day: 'numeric', month: 'long' })} · weekly pattern: ${st.base ? 'working' : 'off'}`),
      opt('off', 'Off this day'), opt('on', 'Working this day'), opt('normal', 'Back to the weekly pattern'), h('label', { class: 'field' }, h('span', {}, 'Note'), note), clash);
    openModal(name, body, [{ label: 'Save', class: 'primary', onClick: async close => {
      try {
        await setOverride({ techId: kind === 't' ? person.id : null, profileId: kind === 'r' ? person.user_id : null, date: d,
          working: choice.v === 'normal' ? null : choice.v === 'on', note: note.value.trim() });
        toast('Roster updated', 'success'); close(); draw();
      } catch (e) { toast(errMsg(e), 'error'); }
    } }]);
    if (kind === 't') { // bookings that day for this technician: they stay booked, so show them
      try {
        const [f, t] = dayRange(d);
        const bs = (await fetchBookings({ from: f, to: t, technicianId: person.id })).filter(b => ['Confirmed', 'Arrived', 'In Progress'].includes(b.status));
        if (bs.length) setKids(clash, h('div', { class: 'flag-note' }, h('strong', {}, `${bs.length} booking${bs.length > 1 ? 's' : ''} that day`),
          h('span', {}, ` · ${bs.map(b => `${timeKey(new Date(b.start_at))} ${b.customer_name}`).join(', ')}. They stay booked, so move them from the Calendar if ${name} is off.`)));
      } catch { /* the roster still works without the list */ }
    }
  }

  const go = n => { S.week = addDays(S.week, n * 7); load(); };
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Roster'),
    h('div', { class: 'jc-nav', style: 'margin-bottom:.75rem' }, h('button', { class: 'btn', 'aria-label': 'Previous week', onclick: () => go(-1) }, '‹'),
      h('button', { class: 'btn', onclick: () => { S.week = startOfWeek(todayKey()); load(); } }, 'This week'), h('button', { class: 'btn', 'aria-label': 'Next week', onclick: () => go(1) }, '›'), label),
    h('p', { class: 'hint' }, 'Click a day to mark someone off (or working). The weekly pattern is set in Setup → Technicians and Staff. A day marked off cannot be booked.'), grid);
  await load();
  return { refresh: load };
}
