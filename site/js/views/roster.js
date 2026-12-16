import { state, fetchStaff, fetchOverrides, fetchBookings, setOverride, worksOn, addAbsence, cancelAbsence } from '../store.js?v=202612161839';
import { h, toast, errMsg, openModal, setKids } from '../ui.js?v=202612161839';
import { attentionBox, loadAttention } from '../absence.js?v=202612161839';
import { todayKey, addDays, weekdayOf, startOfWeek, fmtDay, dayRange, timeKey, dateKey } from '../logic.js?v=202612161839';

// Roster: who works on which day. Click a cell to switch one day to Off (or Working) without touching the weekly pattern.
export async function mount(root) {
  const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
  const S = { week: startOfWeek(todayKey()), reception: [], closed: { t: ls.get('roster-t-closed') === '1', r: ls.get('roster-r-closed') === '1' } };
  const grid = h('div', { class: 'table-wrap' });
  const attn = h('div', {});
  async function drawAttention() { setKids(attn, attentionBox(await loadAttention(), async () => { await load(); }) || ''); }
  const label = h('strong', { class: 'jc-datelabel' });
  const days = () => Array.from({ length: 7 }, (_, i) => addDays(S.week, i));

  async function load() {
    try {
      const [ov, staff] = await Promise.all([fetchOverrides(S.week, addDays(S.week, 6)), fetchStaff()]);
      // keep other weeks' overrides already cached; replace this week's
      const keep = (state.overrides || []).filter(o => o.work_date < S.week || o.work_date > addDays(S.week, 6));
      state.overrides = [...keep, ...ov];
      S.reception = staff.filter(p => p.role === 'reception' && p.active);
      draw(); drawAttention();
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
      const ab = !st.on && st.ov?.absence_type;
      return h('td', { class: 'rs-cell' }, h('button', { type: 'button', class: `rs-btn ${st.on ? 'on' : 'off'}${st.ov ? ' changed' : ''}${ab ? ' abs' : ''}`, title: st.ov?.note || '', onclick: () => dialog(kind, person, d, st) },
        ab ? st.ov.absence_type : st.on ? 'Working' : 'Off', st.ov ? h('span', { class: 'rs-flag' }, st.ov.note ? st.ov.note : ab ? '' : 'changed') : null));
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
      opt('off', 'Off this day'), opt('on', 'Working this day'), opt('normal', 'Back to the weekly pattern'),
      st.ov?.absence_group ? opt('cancelabs', `Cancel the whole absence (${(state.overrides || []).filter(o => o.absence_group === st.ov.absence_group).length} days)`) : null, h('label', { class: 'field' }, h('span', {}, 'Note'), note), clash);
    openModal(name, body, [{ label: 'Save', class: 'primary', onClick: async close => {
      try {
        if (choice.v === 'cancelabs') { await cancelAbsence(st.ov.absence_group); toast('Absence cancelled', 'success'); close(); draw(); drawAttention(); return; }
        await setOverride({ techId: kind === 't' ? person.id : null, profileId: kind === 'r' ? person.user_id : null, date: d,
          working: choice.v === 'normal' ? null : choice.v === 'on', note: note.value.trim() });
        toast('Roster updated', 'success'); close(); draw(); drawAttention();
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

  function absenceDialog() {
    const people = [...state.technicians.filter(t => t.active).map(t => ({ kind: 't', id: t.id, name: t.name })), ...S.reception.map(p => ({ kind: 'r', id: p.user_id, name: `${p.full_name || p.email || 'Reception'} (reception)` }))];
    const who = h('select', { 'aria-label': 'Who' }, ...people.map((p, i) => h('option', { value: String(i) }, p.name)));
    const type = h('select', { 'aria-label': 'Type' }, ...['Annual leave', 'Sick leave', 'Unpaid leave', 'Other'].map(t => h('option', { value: t }, t)));
    const from = h('input', { type: 'date', value: todayKey() }), to = h('input', { type: 'date', value: todayKey() });
    const note = h('input', { type: 'text', placeholder: 'Optional, e.g. flying home', maxlength: 120 });
    const clash = h('div', {});
    const err = h('p', { class: 'hint error' });
    async function check() {
      setKids(clash, ''); const p = people[+who.value];
      if (!p || p.kind !== 't' || !from.value || !to.value || to.value < from.value) return;
      try {
        const [f] = dayRange(from.value), [, t] = dayRange(to.value);
        const bs = (await fetchBookings({ from: f, to: t, technicianId: p.id })).filter(b => ['Confirmed', 'Arrived', 'In Progress'].includes(b.status));
        if (bs.length) setKids(clash, h('div', { class: 'flag-note' }, h('strong', {}, `${bs.length} booking${bs.length > 1 ? 's' : ''} in these days`),
          h('span', {}, ` · ${bs.slice(0, 6).map(b => `${fmtDay(dateKey(new Date(b.start_at)), { day: 'numeric', month: 'short' })} ${timeKey(new Date(b.start_at))} ${b.customer_name}`).join(', ')}${bs.length > 6 ? '…' : ''}. After you save, they are listed on this page to reassign.`)));
      } catch { /* the form still works */ }
    }
    [who, from, to].forEach(e => e.addEventListener('change', () => { if (to.value < from.value) to.value = from.value; check(); }));
    const field = (t, el) => h('label', { class: 'field' }, h('span', {}, t), el);
    openModal('Add absence', h('div', { class: 'stack' }, field('Who', who), field('Type', type),
      h('div', { class: 'row gap' }, field('From', from), field('To (last day)', to)), field('Note', note), clash, err), [{ label: 'Save absence', class: 'primary', onClick: async close => {
        const p = people[+who.value];
        if (!from.value || !to.value || to.value < from.value) { err.textContent = 'Choose the first and last day (the last day cannot be before the first).'; return; }
        const n = await addAbsence({ techId: p.kind === 't' ? p.id : null, profileId: p.kind === 'r' ? p.id : null, type: type.value, from: from.value, to: to.value, note: note.value.trim() });
        toast(`Absence saved (${n} day${n > 1 ? 's' : ''})`, 'success'); close(); draw(); drawAttention();
      } }]);
    check();
  }

  const go = n => { S.week = addDays(S.week, n * 7); load(); };
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Roster'),
    h('div', { class: 'jc-nav', style: 'margin-bottom:.75rem' }, h('button', { class: 'btn', 'aria-label': 'Previous week', onclick: () => go(-1) }, '‹'),
      h('button', { class: 'btn', onclick: () => { S.week = startOfWeek(todayKey()); load(); } }, 'This week'), h('button', { class: 'btn', 'aria-label': 'Next week', onclick: () => go(1) }, '›'), label, h('button', { class: 'btn primary', style: 'margin-left:auto', onclick: absenceDialog }, '+ Add absence')),
    attn,
    h('p', { class: 'hint' }, 'Click a day to mark someone off (or working). The weekly pattern is set in Setup → Technicians and Staff. A day marked off cannot be booked.'), grid);
  await load();
  return { refresh: load };
}
