import {
  state, findCustomerByPhone, createBooking, editBooking, fetchBooking, fetchBookings, fetchDayBlocks, comboParts, worksOn, techName, salonName,
} from '../store.js?v=202612161322';
import { h, toast, errMsg, money, debounce, confirmDialog, serviceOptions, setKids, openModal, priceCell, flagBanner, categoryChips, categoriesOf } from '../ui.js?v=202612161322';
import {
  todayKey, fmtDayLong, fmtDateTime, minutesToTime, minutesOf, waNumber, toDate, dateKey, timeKey, round2,
  expandCart, assignTechnicians, suggestTimes, priceFor, layoutLanes, dayRange,
} from '../logic.js?v=202612161322';

// Steps 1–5: customer → where → date & time → services → submit → confirm with the client. Also edits a Confirmed booking (#/booking/<id>).
export async function mount(root, { arg } = {}) {
  const S = { cart: [], loc: 'IS', date: todayKey(), time: '10:00', customer: null, busy: false, blocks: [], plan: null, alts: [], reason: '', editing: null };
  const pre = state.prefill; state.prefill = null;
  // opening hours come from Setup, never a fixed time. A slot that has already started is not offered for a new booking.
  const stepMin = () => state.settings.slot_minutes || 30;
  const slotPast = (date, t) => !S.editing && toDate(date, t).getTime() + stepMin() * 60000 <= Date.now();
  function startFor(date) {
    const open = minutesOf(state.settings.open_time), close = minutesOf(state.settings.close_time);
    for (let m = open; m < close; m += stepMin()) { const t = minutesToTime(m); if (!slotPast(date, t)) return t; }
    return minutesToTime(open);
  }
  S.time = startFor(S.date);
  if (pre) { S.date = pre.date || S.date; S.time = pre.time || startFor(pre.date || S.date); }

  const field = (label, el) => h('label', { class: 'field' }, h('span', {}, label), el);

  // ---- 1 customer ----
  const phone = h('input', { type: 'tel', placeholder: 'e.g. 050 123 4567', autocomplete: 'off', oninput: debounce(lookupCustomer, 400) });
  const first = h('input', { type: 'text', placeholder: 'First name', autocomplete: 'off', oninput: () => renderSummary() });
  const last = h('input', { type: 'text', placeholder: 'Last name', autocomplete: 'off' });
  const email = h('input', { type: 'email', placeholder: 'Optional' });
  const notes = h('input', { type: 'text', placeholder: 'Optional — allergies, preferences…' });
  const custBadge = h('div', { class: 'cust-badge', hidden: true });

  async function lookupCustomer() {
    try {
      const c = await findCustomerByPhone(phone.value);
      S.customer = c;
      if (!c) {
        custBadge.className = 'cust-badge new';
        custBadge.hidden = phone.value.replace(/\D/g, '').length < 7;
        custBadge.replaceChildren('New customer — will be added to the database');
        return;
      }
      first.value = c.first_name || ''; last.value = c.last_name || '';
      if (!email.value.trim() && c.email) email.value = c.email;
      const st = c.stats || {};
      custBadge.className = 'cust-badge returning';
      custBadge.hidden = false;
      setKids(custBadge,
        h('strong', {}, `Returning customer · ${st.visits || 0} visit${st.visits === 1 ? '' : 's'}`),
        c.viaOld ? ` · found by an old number, main number ${c.phone}` : '',
        st.last_visit ? ` · last visit ${fmtDateTime(st.last_visit)}` : '',
        st.total_spent ? ` · spent ${money(st.total_spent, 0)}` : '',
        st.no_shows ? ` · ${st.no_shows} no-show${st.no_shows > 1 ? 's' : ''}` : '',
        st.late_changes ? ` · ${st.late_changes} late change${st.late_changes > 1 ? 's' : ''}` : '',
        flagBanner(c));
      renderSummary();
    } catch (e) { toast(errMsg(e), 'error'); }
  }

  // ---- 2 where ----
  const locBtns = [['IS', 'In salon'], ['HS', 'Home service']].map(([v, l]) =>
    h('button', { type: 'button', class: 'seg', 'data-loc': v, onclick: () => setLoc(v) }, l));
  const area = h('select', { 'aria-label': 'Area', onchange: () => { replan(); } },
    h('option', { value: '' }, 'Choose area…'), ...state.areas.filter(a => a.active).map(a => h('option', { value: a.id }, `${a.name} · ${a.travel_mins} min travel`)));
  const building = h('input', { type: 'text', placeholder: 'Building / villa' });
  const unit = h('input', { type: 'text', placeholder: 'Apartment / landmark' });
  const contact = h('input', { type: 'tel', placeholder: 'On-site contact (defaults to the customer mobile)' });
  const addrBox = h('div', { class: 'grid2' }, field('Area *', area), field('Building / villa *', building), field('Apartment / landmark *', unit), field('On-site contact', contact));

  function setLoc(v) {
    if (v === S.loc) return;
    const bad = S.cart.filter(it => (it.type === 'service' ? priceFor(it.service, v) : priceFor(it.combo, v)) == null
      || (it.type === 'combo' && it.parts.some(p => priceFor(p, v) == null)));
    if (bad.length) { S.cart = S.cart.filter(it => !bad.includes(it)); toast(`Removed: ${bad.map(b => (b.service || b.combo).name).join(', ')} (not offered at home)`, 'info'); }
    S.loc = v; syncLoc(); renderPicker(); replan();
  }
  function syncLoc() {
    locBtns.forEach(b => b.classList.toggle('active', b.dataset.loc === S.loc));
    addrBox.hidden = S.loc !== 'HS';
  }

  // ---- 3 date & time ----
  const dateInput = h('input', { type: 'date', value: S.date, min: todayKey(), onchange: () => { S.date = dateInput.value || todayKey(); S.time = startFor(S.date); S.pickFirst = true; replan(); } });
  // time picker: a grid of slot buttons (taken times are greyed out once services are chosen)
  const slotGrid = h('div', { class: 'time-grid', role: 'group', 'aria-label': 'Start time' });
  function drawSlots() {
    const open = minutesOf(state.settings.open_time), close = minutesOf(state.settings.close_time), step = state.settings.slot_minutes;
    const btns = [];
    for (let m = open; m < close; m += step) {
      const t = minutesToTime(m);
      const past = slotPast(S.date, t), free = !past && (S.free ? S.free.has(t) : true);
      btns.push(h('button', { type: 'button', class: `time-btn${t === S.time ? ' active' : ''}${free ? '' : ' taken'}`, title: past ? 'This time has passed' : free ? '' : 'Not available for these services',
        onclick: () => { S.time = t; replan(); } }, t));
    }
    setKids(slotGrid, ...btns);
  }
  const slotMsg = h('div', { class: 'slot-msg' });
  const suggestBox = h('div', { class: 'suggest' });
  const preview = h('div', { class: 'dp' });
  const whenBtn = h('button', { type: 'button', class: 'picker-btn when-btn', onclick: () => openWhen() });
  const whenNote = h('div', { class: 'when-note' });
  // date next to the start time, and the day's schedule right under the services (the same date as the pop-up)
  const dateInline = h('input', { type: 'date', value: S.date, min: todayKey(), 'aria-label': 'Date', onchange: () => { S.date = dateInline.value || todayKey(); S.time = startFor(S.date); S.pickFirst = true; replan(); } });
  const sched = h('div', { class: 'sched' });
  function updateWhen() {
    whenBtn.textContent = `🕒  ${S.time}  —  see free times`;
    dateInline.value = S.date; dateInput.value = S.date;
    if (!S.cart.length) setKids(whenNote, h('p', { class: 'hint' }, 'Add the services first, then choose the date and time.'));
    else if (S.plan) setKids(whenNote, h('p', { class: 'ok' }, S.arrived ? `✓ The start time stays at ${S.time} (the customer is here)` : `✓ ${S.time} is free`));
    else if (S.arrived) setKids(whenNote, h('p', { class: 'hint error' }, `${S.time} doesn't work: ${S.reason || 'no free time'}. The customer is here, so the start time cannot move. Choose another technician for the service that clashes.`));
    else setKids(whenNote, h('p', { class: 'hint error' }, `${S.time} doesn't work: ${S.reason || 'no free time'}. Click above to see the nearest free times.`));
  }
  // date & time pop-up: date, suggestions, time grid and a mini schedule of the day
  function openWhen() {
    replan();
    openModal('Date & time', h('div', { class: 'stack' }, field('Date', dateInput), suggestBox, h('div', { class: 'field' }, h('span', {}, 'Start time'), slotGrid), slotMsg, preview),
      [{ label: 'Done', class: 'primary', onClick: async close => close() }], { onClose: updateWhen });
  }
  // day preview in the same look as the Calendar page: existing bookings plus this one in green
  function drawPreview() {
    const PPM = 1.1, open = minutesOf(state.settings.open_time), close = minutesOf(state.settings.close_time);
    const dayStart = toDate(S.date, minutesToTime(open)).getTime();
    const y = ms => Math.max(0, Math.min((close - open) * PPM, ((ms - dayStart) / 60000) * PPM));
    const height = (close - open) * PPM;
    const mine = new Map();
    for (const l of S.plan || []) { const a = mine.get(l.techId) || []; a.push(l); mine.set(l.techId, a); }
    // only the technicians doing this booking: the ones picked on the lines, or the ones the system assigned
    const chosen = new Set([...mine.keys(), ...S.cart.flatMap(it => (it.type === 'service' ? [it.techId] : Object.values(it.techIds || {}))).filter(Boolean)]);
    let techs = state.technicians.filter(t => t.active && chosen.has(t.id));
    if (!techs.length) {
      const ids = S.cart.flatMap(it => (it.type === 'service' ? [it.service.id] : it.parts.map(pt => pt.id)));
      techs = state.technicians.filter(t => t.active && (!ids.length || (ids.some(id => state.techServices.get(t.id)?.has(id)) && (S.loc === 'IS' || t.does_home))));
    }
    const gutter = h('div', { class: 'cal-gutter', style: `height:${height}px` },
      ...Array.from({ length: Math.floor((close - open) / 60) + 1 }, (_, i) => {
        const m = open + i * 60;
        return m <= close ? h('div', { class: 'cal-hour', style: `top:${(m - open) * PPM}px` }, minutesToTime(m)) : null;
      }));
    const bodyCols = techs.map(t => {
      const on = worksOn(t.id, S.date);
      const items = layoutLanes((S.dayBookings || []).filter(b => (b.booking_lines || []).some(l => l.technician_id === t.id && l.status === 'active')).map(b => {
        const ls = b.booking_lines.filter(l => l.technician_id === t.id && l.status === 'active');
        return { b, ls, start: Math.min(...ls.map(l => +new Date(l.start_at))), end: Math.max(...ls.map(l => +new Date(l.end_at))) };
      }));
      const existing = items.map(it => h('div', { class: `cal-block st-${it.b.status.toLowerCase().replace(/\s+/g, '-')}`,
        style: `top:${y(it.start)}px;height:${Math.max(y(it.end) - y(it.start) - 2, 20)}px;left:calc(${it.lane * 100 / it.lanes}% + 2px);width:calc(${100 / it.lanes}% - 4px);cursor:default` },
        h('strong', {}, `${timeKey(new Date(it.start))}–${timeKey(new Date(it.end))}`), h('span', {}, it.b.customer_name), h('small', {}, it.ls.map(l => l.name).join(', '))));
      const ours = (mine.get(t.id) || []).map(l => h('div', { class: 'cal-block new', style: `top:${y(l.start)}px;height:${Math.max(y(l.end) - y(l.start) - 2, 20)}px;left:2px;right:2px;cursor:default` },
        h('strong', {}, `${timeKey(new Date(l.start))}–${timeKey(new Date(l.end))}`), h('span', {}, 'This booking'), h('small', {}, l.name)));
      return h('div', { class: `cal-col${on ? '' : ' off'}`, style: `height:${height}px;background-size:100% ${30 * PPM}px;cursor:default` }, ...existing, ...ours);
    });
    const style = `--cols:${techs.length}`;
    setKids(preview, h('h4', {}, `Schedule · ${fmtDayLong(S.date)}`),
      h('div', { class: 'cal-wrap mini' },
        h('div', { class: 'cal-head', style }, h('div', { class: 'cal-corner' }),
          ...techs.map(t => { const on = worksOn(t.id, S.date); return h('div', { class: `cal-colhead${on ? '' : ' off'}` }, h('strong', {}, t.name), on ? null : h('small', {}, 'Off today')); })),
        h('div', { class: 'cal-body', style }, gutter, ...bodyCols)));
  }

  // the day's schedule as a timeline, one row per technician: existing bookings, and this booking in green
  function drawSchedule() {
    const open = minutesOf(state.settings.open_time), close = minutesOf(state.settings.close_time), span = close - open;
    const dayStart = toDate(S.date, minutesToTime(open)).getTime();
    const pct = ms => Math.max(0, Math.min(100, ((ms - dayStart) / 60000 / span) * 100));
    const techs = state.technicians.filter(t => t.active);
    const hours = []; for (let m = Math.ceil(open / 60) * 60; m <= close; m += 60) hours.push(m);
    const mine = new Map();
    for (const l of S.plan || []) { const a = mine.get(l.techId) || []; a.push(l); mine.set(l.techId, a); }
    // technicians who can do at least one chosen service (and do home visits when it is a home booking); the others are faded
    const svcIds = S.cart.flatMap(it => (it.type === 'service' ? [it.service.id] : it.parts.map(pt => pt.id)));
    const skilled = t => !svcIds.length || (svcIds.some(id => state.techServices.get(t.id)?.has(id)) && (S.loc === 'IS' || t.does_home));
    const grid = `background-image:linear-gradient(90deg,#e4dfd2 1px,transparent 1px);background-size:${(60 / span) * 100}% 100%;background-position:${(((Math.ceil(open / 60) * 60) - open) / span) * 100}% 0`;
    const mkRow = t => {
      const on = worksOn(t.id, S.date);
      const ex = (S.dayBookings || []).filter(b => (b.booking_lines || []).some(l => l.technician_id === t.id && l.status === 'active')).map(b => {
        const ls = b.booking_lines.filter(l => l.technician_id === t.id && l.status === 'active');
        const a = Math.min(...ls.map(l => +new Date(l.start_at))), z = Math.max(...ls.map(l => +new Date(l.end_at)));
        return h('div', { class: 'sch-blk sch-ex', title: `${timeKey(new Date(a))}–${timeKey(new Date(z))}`, style: `left:${pct(a)}%;width:${Math.max(pct(z) - pct(a), 1.5)}%` });
      });
      const ours = (mine.get(t.id) || []).map(l => h('div', { class: 'sch-blk sch-new', title: `${timeKey(new Date(l.start))}–${timeKey(new Date(l.end))} ${l.name}`, style: `left:${pct(l.start)}%;width:${Math.max(pct(l.end) - pct(l.start), 1.5)}%` }));
      return h('div', { class: `sch-row${skilled(t) ? '' : ' sch-dim'}`, title: skilled(t) ? (on ? '' : 'Off today') : 'Not set up for the chosen services' }, h('div', { class: 'sch-name' }, t.name),
        h('div', { class: `sch-lane${on ? '' : ' sch-off'}`, style: grid }, ...ex, ...ours));
    };
    // technicians who can do the chosen services come first; the others are folded away (and faded when shown)
    const can = techs.filter(skilled), others = techs.filter(t => !skilled(t));
    const rows = [...can.map(mkRow), ...(S.showOthers ? others.map(mkRow) : [])];
    const moreBtn = others.length ? h('div', { class: 'sch-more' }, h('button', { type: 'button', class: 'btn small', onclick: () => { S.showOthers = !S.showOthers; drawSchedule(); } },
      S.showOthers ? 'Hide technicians who are not set up for these services' : `${others.length} more technician${others.length > 1 ? 's' : ''} not set up for these services. Show`)) : null;
    setKids(sched, h('h4', { class: 'sch-title' }, `Schedule · ${fmtDayLong(S.date)}`),
      h('div', { class: 'sch-scroll' }, h('div', { class: 'sch' },
        h('div', { class: 'sch-axis' }, h('div', {}), h('div', { class: 'sch-hours' }, hours.map(m => h('span', { style: `left:${((m - open) / span) * 100}%` }, minutesToTime(m))))),
        ...rows)),
      moreBtn,
      h('p', { class: 'hint sch-legend' }, h('span', { class: 'sch-key sch-new' }), ' This booking  ', h('span', { class: 'sch-key sch-ex' }), ' Booked  ', h('span', { class: 'sch-key sch-offkey' }), ' Off  ', S.cart.length ? '· Faded = not set up for the chosen services' : ''));
  }

  // ---- 4 services ----
  // searchable service picker: a table (code | service | min | IS | HS), click a row to add
  const pickBtn = h('button', { type: 'button', class: 'picker-btn', 'aria-haspopup': 'listbox', onclick: () => togglePicker() }, '+ Add a service or combo…');
  const pickSearch = h('input', { type: 'search', class: 'picker-search', placeholder: 'Type a letter or code, e.g. M or NL-…', 'aria-label': 'Search services', oninput: () => drawPicker(),
    onkeydown: e => { if (e.key === 'Escape') togglePicker(false); if (e.key === 'Enter') { e.preventDefault(); pickPanel.querySelector('tr.pick:not(.na)')?.click(); } } });
  const pickBody = h('div', { class: 'picker-list' });
  const pickChips = h('div', {});
  let pickCat = 'All';
  const pickPanel = h('div', { class: 'picker-panel', hidden: true }, h('div', { class: 'picker-top' }, h('strong', {}, 'Add a service or combo'), h('button', { type: 'button', class: 'btn small', onclick: () => togglePicker(false) }, 'Close')), pickSearch, pickChips, pickBody);
  const picker = h('div', { class: 'picker' }, pickBtn, pickPanel);
  function togglePicker(open = pickPanel.hidden) {
    pickPanel.hidden = !open;
    if (open) { pickSearch.value = ''; pickCat = 'All'; drawPicker(); pickSearch.focus(); }
  }
  document.addEventListener('click', e => { if (!root.isConnected) return; if (e.target.isConnected && !picker.contains(e.target)) pickPanel.hidden = true; }); // a target removed by a redraw (a category pill) was inside the panel
  const cartBox = h('div', { class: 'svc-lines' });
  const hsCell = r => priceCell(r, 'price_hs');
  function drawPicker() {
    const PICK_MAX = pickCat === 'All' ? 5 : 200;
    setKids(pickChips, categoryChips(['Combo', ...categoriesOf(state.services.filter(x => x.active))], pickCat, c => { pickCat = c; drawPicker(); }));
    const q = pickSearch.value.trim().toLowerCase();
    const items = [
      ...state.combos.filter(c => c.active).map(r => ({ kind: 'c', r, cat: 'Combo', dur: 0 })),
      ...state.services.filter(x => x.active).map(r => ({ kind: 's', r, cat: r.category, dur: r.duration_mins })),
    ];
    // rank: name starts with > a word in the name starts with > code starts with > contains anywhere
    const rank = it => {
      const name = it.r.name.toLowerCase(), code = it.r.code.toLowerCase();
      if (!q) return 4;
      if (name.startsWith(q)) return 0;
      if (name.split(/[\s+\/-]+/).some(w => w.startsWith(q))) return 1;
      if (code.startsWith(q)) return 2;
      if (`${name} ${code} ${it.cat.toLowerCase()}`.includes(q)) return 3;
      return 9;
    };
    const ranked = items.filter(it => pickCat === 'All' || it.cat === pickCat).map(it => ({ it, k: rank(it) })).filter(x => x.k < 9)
      .sort((x, y) => x.k - y.k || x.it.r.name.localeCompare(y.it.r.name));
    const shown = ranked.slice(0, PICK_MAX);
    const row = ({ it }) => {
      const r = it.r, na = priceFor(r, S.loc) == null;
      return h('tr', { class: `pick${na ? ' na' : ''}`, title: na ? `Not offered ${S.loc === 'HS' ? 'as a home service' : 'in the salon'}` : '', onclick: () => { if (!na) addItem(it.kind + ':' + r.id); } },
        h('td', { class: 'code' }, r.code), h('td', {}, r.name, h('div', { class: 'muted small' }, it.cat)),
        h('td', { class: 'num' }, it.dur ? `${it.dur}` : '—'), h('td', { class: 'num' }, priceCell(r, 'price_is')), h('td', { class: 'num' }, hsCell(r)));
    };
    setKids(pickBody, shown.length ? h('div', {},
      h('table', { class: 'tbl pick-tbl' },
        h('thead', {}, h('tr', {}, ['Code', 'Service', 'Min', 'IS price', 'HS price'].map((t, i) => h('th', { class: i > 1 ? 'num' : '' }, t)))),
        h('tbody', {}, shown.map(row))),
      ranked.length > PICK_MAX ? h('p', { class: 'hint' }, `${ranked.length - PICK_MAX} more — keep typing to narrow it down.`) : null)
      : h('p', { class: 'hint' }, 'Nothing matches.'));
  }
  function renderPicker() { drawPicker(); }
  function addItem(v) {
    togglePicker(false);
    if (v.startsWith('s:')) {
      const svc = state.services.find(s => s.id === v.slice(2));
      S.cart.push({ type: 'service', service: svc, qty: 1, techId: null });
    } else {
      const combo = state.combos.find(c => c.id === v.slice(2));
      S.cart.push({ type: 'combo', combo, parts: comboParts(combo), timing: 'same', techIds: {} });
    }
    replan();
  }

  // technician picker: a button that opens a dropdown with search (like the service picker); a full-screen page on the phone
  let openTech = null; // closes whichever technician dropdown is open
  document.addEventListener('click', e => { if (openTech && root.isConnected && e.target.isConnected && !openTech.wrap.contains(e.target)) openTech.close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && openTech) openTech.close(); });
  function techSelect(serviceId, current, onpick, planTech) {
    const svc = state.services.find(x => x.id === serviceId);
    const label = current ? techName(current) : planTech ? `Auto · ${techName(planTech)}` : 'Auto';
    const list = state.technicians.filter(t => t.active && state.techServices.get(t.id)?.has(serviceId) && (S.loc === 'IS' || t.does_home));
    const q = h('input', { type: 'search', class: 'picker-search', placeholder: 'Search by name', 'aria-label': 'Search technician', autocomplete: 'off' });
    const box = h('div', { class: 'tp-list' });
    const panel = h('div', { class: 'picker-panel tp-panel', hidden: true });
    const btn = h('button', { type: 'button', class: 'picker-btn tech-sel', 'aria-haspopup': 'listbox', 'aria-label': 'Technician' }, label);
    const wrap = h('div', { class: 'tp-wrap' }, btn, panel);
    const close = () => { panel.hidden = true; if (openTech?.wrap === wrap) openTech = null; };
    const choose = v => { close(); onpick(v); replan(); };
    const busy = t => {
      const a = toDate(S.date, S.time).getTime(), z = a + (svc?.duration_mins || 30) * 60000;
      return (S.dayBookings || []).some(b => (b.booking_lines || []).some(l => l.technician_id === t.id && l.status === 'active' && +new Date(l.start_at) < z && +new Date(l.end_at) > a));
    };
    const row = (v, name, note, cls = '') => h('button', { type: 'button', class: `tp-row${v === (current || '') ? ' on' : ''}`, onclick: () => choose(v) },
      h('span', {}, (v === (current || '') ? '✓ ' : '') + name), h('span', { class: `small ${cls}` }, note));
    const draw = () => {
      const f = q.value.trim().toLowerCase(), hits = list.filter(t => t.name.toLowerCase().includes(f));
      setKids(box,
        f ? null : row('', 'Auto', 'system picks the first free'),
        ...hits.map(t => { const bz = busy(t); return row(t.id, t.name, bz ? `busy at ${S.time}` : `free at ${S.time}`, bz ? 'tp-busy' : 'muted'); }),
        hits.length ? null : h('p', { class: 'hint' }, `No technician matches "${q.value}".`),
        h('p', { class: 'hint small' }, `Only technicians set up for this service are listed. ${f ? `${hits.length} of ${list.length} match.` : `${list.length} available.`}`));
    };
    q.addEventListener('input', draw);
    q.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); const f = q.value.trim().toLowerCase(), t = list.find(x => x.name.toLowerCase().includes(f)); if (t) choose(t.id); else if (!f) choose(''); } });
    setKids(panel, h('div', { class: 'picker-top' }, h('strong', {}, `Technician · ${svc?.name || ''}`), h('button', { type: 'button', class: 'btn small', onclick: close }, 'Close')), q, box);
    btn.addEventListener('click', () => {
      if (!panel.hidden) return close();
      openTech?.close();
      q.value = ''; draw(); panel.hidden = false; openTech = { wrap, close };
      // the table scrolls, so the dropdown is placed against the window instead of inside the cell
      if (window.innerWidth > 640) {
        const r = btn.getBoundingClientRect(), w = 300, left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
        const room = window.innerHeight - r.bottom - 12, up = room < 260 && r.top > room;
        panel.style.cssText = `position:fixed;width:${w}px;left:${left}px;right:auto;${up ? `bottom:${window.innerHeight - r.top + 4}px;top:auto;max-height:${r.top - 12}px` : `top:${r.bottom + 4}px;max-height:${room}px`};overflow-y:auto`;
      } else panel.style.cssText = '';
      q.focus();
    });
    return wrap;
  }

  function renderCart() {
    if (!S.cart.length) { setKids(cartBox, h('p', { class: 'hint' }, 'No services yet. Add at least one.')); return; }
    const lineOf = (it, svc) => S.plan?.find(l => l.item === it && l.service.id === svc.id);
    const when = l => (l ? `${timeKey(new Date(l.start))}–${timeKey(new Date(l.end))}` : '—');
    const rows = [];
    S.cart.forEach((it, i) => {
      const remove = h('button', { class: 'btn small danger', type: 'button', onclick: async () => { const it = S.cart[i]; if (await confirmDialog(`Remove ${(it.service || it.combo).name} from this booking?`, 'Remove', true)) { S.cart.splice(i, 1); replan(); } } }, 'Remove');
      if (it.type === 'service') {
        const l = lineOf(it, it.service);
        rows.push(h('tr', {},
          h('td', {}, h('strong', {}, it.service.name), h('div', { class: 'muted small' }, `${it.service.code} · ${it.service.duration_mins * it.qty} min`)),
          h('td', { class: 'nowrap' }, when(l)),
          h('td', {}, techSelect(it.service.id, it.techId, v => { it.techId = v; }, !it.techId && l?.techId)),
          h('td', { class: 'num' }, (it.service.price_type === 'from' ? 'from ' : '') + money(priceFor(it.service, S.loc) * it.qty)),
          h('td', {}, remove)));
        return;
      }
      rows.push(h('tr', { class: 'combo-head' },
        h('td', { colspan: 2 }, h('strong', {}, it.combo.name), h('div', { class: 'muted small' }, it.combo.code)),
        h('td', { colspan: 1 }, h('select', { 'aria-label': 'Combo timing', onchange: e => { it.timing = e.target.value; replan(); } },
          h('option', { value: 'same', selected: it.timing === 'same' }, 'Same time'), h('option', { value: 'sequential', selected: it.timing === 'sequential' }, 'One after the other'))),
        h('td', { class: 'num' }, money(priceFor(it.combo, S.loc))),
        h('td', {}, remove)));
      for (const pt of it.parts) {
        const l = lineOf(it, pt);
        rows.push(h('tr', { class: 'combo-part' },
          h('td', {}, `↳ ${pt.name}`, h('div', { class: 'muted small' }, `${pt.code} · ${pt.duration_mins} min`)),
          h('td', { class: 'nowrap' }, when(l)),
          h('td', {}, techSelect(pt.id, it.techIds[pt.id], v => { it.techIds[pt.id] = v; }, !it.techIds[pt.id] && l?.techId)),
          h('td', { class: 'num muted' }, l ? money(l.price) : ''), h('td', {})));
      }
    });
    setKids(cartBox, h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl svc-tbl' },
      h('thead', {}, h('tr', {}, ['Service', 'Time', 'Technician', 'Price', ''].map((t, k) => h('th', { class: k === 3 ? 'num' : '' }, t)))),
      h('tbody', {}, rows))));
  }

  // ---- planning ----
  let seq = 0;
  async function replan() {
    const my = ++seq;
    syncLoc();
    try {
      S.blocks = await fetchDayBlocks(S.date, S.editing?.id);
      const [df, dt] = dayRange(S.date);
      S.dayBookings = (await fetchBookings({ from: df, to: dt })).filter(b => b.id !== S.editing?.id && !['Cancelled', 'No Show'].includes(b.status));
    } catch (e) { toast(errMsg(e), 'error'); }
    if (my !== seq) return;
    const wd = state.settings.closed_weekdays || [];
    S.plan = null; S.alts = []; S.reason = '';
    if (S.cart.length) {
      const ctx = {
        technicians: state.technicians, techServices: state.techServices, busy: S.blocks, loc: S.loc,
        travel: state.areas.find(a => a.id === area.value)?.travel_mins ?? 0, buffer: state.settings.buffer_minutes,
        works: worksOn, openTime: state.settings.open_time, closeTime: state.settings.close_time, slotMinutes: state.settings.slot_minutes,
      };
      if (S.loc === 'HS' && !area.value) S.reason = 'Choose the area first so travel time can be blocked.';
      else {
        const r = suggestTimes(S.cart, ctx, S.date, S.time);
        if (r.exact) S.plan = r.plan_fix = r.exact.plan;
        else {
          const { lines } = expandCart(S.cart, S.loc, toDate(S.date, S.time).getTime());
          S.reason = assignTechnicians(lines, { ...ctx, date: S.date }).reason || 'No free time.';
        }
        S.alts = r.alts;
        if (!r.exact && !wd.includes(new Date(S.date).getUTCDay()) && !r.alts.length) S.reason += ' Try another date.';
      }
    }
    S.free = null;
    if (S.cart.length && !S.reason.startsWith('Choose the area')) {
      const ctx2 = { technicians: state.technicians, techServices: state.techServices, busy: S.blocks, loc: S.loc,
        travel: state.areas.find(a => a.id === area.value)?.travel_mins ?? 0, buffer: state.settings.buffer_minutes, works: worksOn, date: S.date };
      const closeMs = toDate(S.date, state.settings.close_time.slice(0, 5)).getTime();
      S.free = new Set();
      for (let m = minutesOf(state.settings.open_time); m < minutesOf(state.settings.close_time); m += state.settings.slot_minutes) {
        const { lines, end } = expandCart(S.cart, S.loc, toDate(S.date, minutesToTime(m)).getTime());
        if (!slotPast(S.date, minutesToTime(m)) && end <= closeMs && assignTechnicians(lines, ctx2).ok) S.free.add(minutesToTime(m));
      }
    }
    if (S.pickFirst && S.free && S.free.size && !S.free.has(S.time)) { S.time = [...S.free][0]; S.pickFirst = false; return replan(); }
    S.pickFirst = false;
    drawSlots(); drawPreview(); drawSchedule(); renderSuggest(); renderCart(); renderSlotMsg(); updateWhen(); renderSummary();
  }
  function renderSuggest() {
    if (!S.cart.length) return setKids(suggestBox, h('p', { class: 'hint' }, 'Add the services first, then the available times for the chosen date appear here.'));
    if (!S.free) return setKids(suggestBox);
    const times = [...S.free].slice(0, 4);
    if (!times.length) return setKids(suggestBox, h('p', { class: 'hint error' }, 'No time is free on this date for these services. Try another date.'));
    setKids(suggestBox, h('div', { class: 'chips' }, h('strong', {}, 'Suggested: '),
      ...times.map(t => h('button', { type: 'button', class: 'chip', onclick: () => { S.time = t; replan(); } }, t))));
  }
  function renderSlotMsg() {
    if (!S.cart.length) return setKids(slotMsg);
    if (S.plan) return setKids(slotMsg, h('p', { class: 'ok' }, `✓ ${S.time} is free`));
    setKids(slotMsg, h('p', { class: 'hint error' }, `${S.time} doesn't work: ${S.reason}`),
      S.alts.length ? h('div', { class: 'chips' }, h('span', { class: 'muted' }, 'Nearest free times: '),
        ...S.alts.map(a => h('button', { type: 'button', class: 'chip', onclick: () => { S.time = a.time; replan(); } }, a.time))) : null);
  }

  // ---- summary & submit ----
  const summary = h('section', { class: 'card summary' });
  const submitBtn = h('button', { class: 'btn primary block', type: 'button', onclick: submit }, 'Confirm booking');
  function totals() {
    const sub = round2((S.plan || []).reduce((a, l) => a + l.price * l.qty, 0));
    const vat = round2(sub * state.settings.vat_rate);
    return { sub, vat, total: round2(sub + vat) };
  }
  function renderSummary() {
    const t = totals();
    const missing = [];
    if (!first.value.trim() && !S.editing) missing.push('first name');
    if (!phone.value.trim() && !S.editing) missing.push('mobile');
    if (!S.cart.length) missing.push('a service');
    else if (!S.plan) missing.push('a free time');
    if (S.loc === 'HS' && (!area.value || !building.value.trim() || !unit.value.trim())) missing.push('home address');
    const row = (k, v) => h('div', { class: 'sum-row' }, h('span', { class: 'muted' }, k), h('span', {}, v));
    const endMs = S.plan ? Math.max(...S.plan.map(l => l.end)) : null;
    const explicit = new Set(S.cart.flatMap(it => (it.type === 'service' ? [it.techId] : Object.values(it.techIds || {}))).filter(Boolean));
    setKids(summary,
      h('h3', {}, S.editing ? `Edit ${S.editing.ref}` : 'Booking summary'),
      row('Customer', `${first.value.trim()} ${last.value.trim()}`.trim() || '—'),
      row('Where', S.loc === 'HS' ? 'Home service' : 'In salon'),
      row('Date', fmtDayLong(S.date)),
      row('Time', endMs ? `${S.time} – ${timeKey(new Date(endMs))}` : S.time),
      ...(S.plan ? [...new Set(S.plan.map(l => l.techId))].map(id => row('Technician', explicit.has(id) ? techName(id) : `${techName(id)} (auto)`)) : []),
      h('hr'),
      row('Subtotal', money(t.sub)), row(`VAT ${Math.round(state.settings.vat_rate * 100)}%`, money(t.vat)),
      h('div', { class: 'sum-row total' }, h('span', {}, 'Estimated total'), h('span', {}, money(t.total))),
      h('p', { class: 'hint' }, S.arrived ? 'Changes are logged and the technician sees them when they press Start.' : 'Services you add now are part of the booking. Extras during the visit are added by the technician.'),
      missing.length ? h('p', { class: 'hint' }, `Still needed: ${missing.join(', ')}`) : null,
      submitBtn);
    submitBtn.disabled = missing.length > 0 || S.busy;
    submitBtn.textContent = S.editing ? 'Save changes' : 'Confirm booking';
  }

  async function submit() {
    if (S.busy) return;
    if (!S.editing && slotPast(S.date, S.time)) { toast('That time has already passed. Pick a time from now on.', 'error'); return; }
    S.busy = true; renderSummary();
    try {
      const f = {
        first: first.value.trim(), last: last.value.trim(), phone: phone.value.trim(), email: email.value.trim(), notes: notes.value.trim(),
        start: toDate(S.date, S.time), loc: S.loc, areaId: area.value, building: building.value.trim(), unit: unit.value.trim(),
        contact: contact.value.trim() || phone.value.trim(), plan: S.plan,
      };
      const b = S.editing ? await editBooking(S.editing.id, f) : await createBooking(f);
      if (S.arrived) { toast('Services updated. The technician will see the change when they press Start.', 'success'); location.hash = `#/jobcards/${b.id}`; return; }
      showSuccess(b, S.plan);
    } catch (e) {
      toast(errMsg(e), 'error');
      if (e.code === '23P01') await replan();
    } finally { S.busy = false; if (root.contains(summary)) renderSummary(); }
  }

  // Step 5 — confirm with the client and direct them to the technician
  function showSuccess(b, plan) {
    const techs = [...new Set(plan.map(l => techName(l.techId)))].join(', ');
    const list = [...new Set(plan.map(l => (l.qty > 1 ? `${l.name} x${l.qty}` : l.name)))].join(', ');
    const t = totals();
    const where = b.location === 'HS' ? `Home service at ${b.addr_building}, ${b.addr_unit}` : `Location: ${salonName()}`;
    const msg = `Hello ${b.customer_name}, your appointment at ${salonName()} is ${S.editing ? 'updated' : 'confirmed'}.\n` +
      `Date: ${fmtDayLong(dateKey(new Date(b.start_at)))}\nTime: ${timeKey(new Date(b.start_at))}\nTechnician: ${techs}\nServices: ${list}\n${where}\n` +
      `Estimated total: ${money(t.total)} (incl. VAT)\n` +
      (b.location === 'HS' ? `Our technician will come to you. Reference: ${b.ref}` : `Please arrive 5 minutes early and ask for ${techs.split(', ')[0]} at reception. Reference: ${b.ref}`);
    const wa = `https://wa.me/${waNumber(phone.value || S.editing?.phone || '')}?text=${encodeURIComponent(msg)}`;
    const kv = (k, v) => h('div', { class: 'conf-row' }, h('span', { class: 'muted' }, k), h('span', {}, v));
    const fresh = () => { if (arg) { location.hash = `#/jobcards/${b.id}`; return; } root.replaceChildren(); mount(root); };
    const body = h('div', { class: 'conf' },
      h('div', { class: 'tick' }, '✓'),
      h('p', { class: 'ref' }, b.ref),
      h('div', { class: 'conf-card' },
        kv('Customer', b.customer_name),
        kv('Date', fmtDayLong(dateKey(new Date(b.start_at)))),
        kv('Time', `${timeKey(new Date(b.start_at))} – ${timeKey(new Date(b.end_at))}`),
        kv('Technician', techs),
        kv('Services', list),
        kv('Where', b.location === 'HS' ? `Home service · ${b.addr_building}, ${b.addr_unit}` : 'In salon'),
        kv('Estimated total', money(t.total) + ' (incl. VAT)')),
      h('label', { class: 'conf-label' }, 'Message to send the client'),
      h('textarea', { rows: 9, readonly: true }, msg));
    openModal(S.editing ? 'Booking updated' : 'Booking confirmed', body, [
      { label: 'Copy message', onClick: async () => { try { await navigator.clipboard.writeText(msg); toast('Message copied', 'success'); } catch { toast('Could not copy — select the text and copy manually', 'error'); } } },
      { label: 'Open in WhatsApp', onClick: async () => { window.open(wa, '_blank', 'noopener'); } },
      { label: 'View in calendar', onClick: async close => { close(); location.hash = '#/calendar'; } },
      { label: S.editing ? 'Done' : 'New booking', class: 'primary', onClick: async close => close() },
    ], { onClose: fresh });
  }

  // ---- edit mode: load the booking and rebuild the cart ----
  if (arg) {
    try {
      const b = await fetchBooking(arg);
      if (!['Confirmed', 'Arrived'].includes(b.status)) { root.replaceChildren(h('p', { class: 'hint error' }, 'Services can be changed only before the technician starts. After that, the technician adds extras and reception confirms them on the job card.')); return; }
      S.arrived = b.status === 'Arrived';
      S.editing = { id: b.id, ref: b.ref, phone: b.customers?.phone };
      S.loc = b.location; S.date = dateKey(new Date(b.start_at)); S.time = timeKey(new Date(b.start_at));
      const names = b.customer_name.split(' ');
      first.value = names[0]; last.value = names.slice(1).join(' ');
      phone.value = b.customers?.phone || ''; phone.disabled = first.disabled = last.disabled = true;
      notes.value = b.notes || '';
      area.value = b.area_id || ''; building.value = b.addr_building || ''; unit.value = b.addr_unit || ''; contact.value = b.addr_contact || '';
      dateInput.value = S.date; dateInput.removeAttribute('min');
      const lines = (b.booking_lines || []).filter(l => l.status === 'active').sort((x, y) => x.group_no - y.group_no);
      const groups = new Map();
      for (const l of lines) groups.set(l.group_no, [...(groups.get(l.group_no) || []), l]);
      for (const ls of groups.values()) {
        const svc = id => state.services.find(s => s.id === id);
        if (ls[0].combo_id) {
          const combo = state.combos.find(c => c.id === ls[0].combo_id);
          S.cart.push({ type: 'combo', combo, parts: comboParts(combo), timing: new Set(ls.map(l => l.start_at)).size > 1 ? 'sequential' : 'same',
            techIds: Object.fromEntries(ls.map(l => [l.service_id, l.technician_id])) });
        } else S.cart.push({ type: 'service', service: svc(ls[0].service_id), qty: ls[0].qty, techId: ls[0].technician_id });
      }
    } catch (e) { root.replaceChildren(h('p', { class: 'hint error' }, errMsg(e))); return; }
  }

  // ---- layout ----
  root.replaceChildren(
    h('h2', { class: 'view-title' }, S.editing ? `Edit booking ${S.editing.ref}` : 'New booking'),
    S.arrived ? h('p', { class: 'hint' }, 'The customer has arrived. Changes are logged and the technician sees them when they press Start. The start time stays the same.') : '',
    h('div', { class: 'booking-grid' },
      h('div', { class: 'col' },
        h('section', { class: 'card' },
          h('h3', {}, '1 · Customer & where'),
          h('div', { class: 'grid2' }, field('Mobile number *', phone), field('First name *', first)),
          custBadge,
          h('div', { class: 'grid2' }, field('Last name', last), field('Email', email)),
          field('Booking notes', notes),
          h('div', { class: 'segmented where' }, locBtns), addrBox),
        h('section', { class: 'card' },
          h('h3', {}, '2 · Services, date & time'),
          picker, cartBox,
          h('div', { class: 'when-bar' }, field('Date', dateInline), h('div', { class: 'field' }, h('span', {}, 'Start time'), whenBtn)),
          whenNote, sched)),
      h('div', { class: 'col sticky' }, summary)));
  [building, unit, contact].forEach(el => el.addEventListener('input', renderSummary));
  renderPicker(); syncLoc(); await replan();
  if (S.arrived) { dateInline.disabled = true; whenBtn.disabled = true; whenBtn.title = 'The customer has arrived, so the start time cannot move'; }
  if (pre?.phone && !S.editing) { phone.value = pre.phone; await lookupCustomer(); }   // "Book another service" from a job card
  if (!S.editing && !pre?.phone) phone.focus();
  return { refresh: () => { if (root.contains(summary) && !S.busy) replan(); } };
}
