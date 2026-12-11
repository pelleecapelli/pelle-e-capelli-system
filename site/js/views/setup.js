import {
  state, saveSettings, saveService, saveTechnician, setTechServices, loadReference, saveArea, saveCombo,
  fetchCommissionRules, addCommissionRule, fetchSalonTargets, addSalonTarget, deleteTechnician, setTechnicianActive, fetchStaff, linkTechnicianLogin } from '../store.js?v=202612112142';
import { h, toast, errMsg, openModal, money, setKids, priceCell, categoryChips, categoriesOf, confirmDialog } from '../ui.js?v=202612112142';
import { WEEKDAYS, todayKey } from '../logic.js?v=202612112142';

const field = (l, el, hint) => h('label', { class: 'field' }, h('span', {}, l), el, hint ? h('small', { class: 'muted' }, hint) : null);
const num = (el, d = 0) => (el.value === '' ? d : Number(el.value));

// Manager: everything the salon decides — hours, menu, prices, team, quotas, targets.
export async function mount(root) {
  const canEdit = state.profile.role === 'manager';
  const S = { tab: 'services', rules: [], targets: [], logins: [] };
  const tabs = h('div', { class: 'range', role: 'tablist' });
  const body = h('div', { class: 'stack' });
  const TABS = [['services', 'Services'], ['combos', 'Combos'], ['team', 'Technicians'], ['targets', 'Targets'], ['areas', 'Home areas'], ['salon', 'Salon']];

  async function refresh() { await loadReference(); [S.rules, S.targets, S.logins] = await Promise.all([fetchCommissionRules().catch(() => []), fetchSalonTargets().catch(() => []), fetchStaff().catch(() => [])]); draw(); }
  const guard = async (fn, msg) => { try { await fn(); if (msg) toast(msg, 'success'); await refresh(); return true; } catch (e) { toast(errMsg(e), 'error'); return false; } };
  const dayChecks = (selected, onChange) => h('div', { class: 'daychecks' }, WEEKDAYS.map((d, i) => {
    const box = h('input', { type: 'checkbox', checked: selected.has(i), 'aria-label': d, onchange: () => onChange(i, box.checked) }); return h('label', { class: 'check' }, box, d);
  }));
  const modal = (title, content, onSave, label = 'Save') => openModal(title, content, [{ label, class: 'primary', onClick: async close => { if (await onSave()) close(); } }]);
  const addBtn = (label, fn) => (canEdit ? h('button', { class: 'btn small primary', type: 'button', onclick: fn }, label) : null);
  const rule = techId => S.rules.filter(r => (r.technician_id === techId || r.technician_id == null) && r.effective_from <= todayKey()).sort((a, b) => (b.technician_id != null) - (a.technician_id != null) || b.effective_from.localeCompare(a.effective_from))[0];

  // ---------------- services ----------------
  function serviceDialog(svc = {}) {
    const f = {
      code: h('input', { type: 'text', value: svc.code || '', placeholder: 'e.g. HR-010' }), name: h('input', { type: 'text', value: svc.name || '' }),
      dur: h('input', { type: 'number', min: 5, step: 5, value: svc.duration_mins ?? 30 }),
      pis: h('input', { type: 'number', min: 0, step: '0.5', value: svc.price_is ?? '', placeholder: 'blank = not offered in the salon' }), phs: h('input', { type: 'number', min: 0, step: '0.5', value: svc.price_hs ?? '', placeholder: 'blank = not at home' }),
      type: h('select', {}, h('option', { value: 'fixed', selected: svc.price_type !== 'from' }, 'Fixed price'), h('option', { value: 'from', selected: svc.price_type === 'from' }, 'From (starting price — final price set on the job card)')),
      active: h('input', { type: 'checkbox', checked: svc.active !== false }),
    };
    const catList = categoriesOf(state.services);
    const NEWC = '__new__';
    const catSel = h('select', {}, h('option', { value: '' }, 'Choose a category…'), ...catList.map(c => h('option', { value: c, selected: c === svc.category }, c)), h('option', { value: NEWC }, '+ Add a new category…'));
    const catNew = h('input', { type: 'text', placeholder: 'New category name, e.g. Bridal', hidden: true });
    catSel.addEventListener('change', () => { catNew.hidden = catSel.value !== NEWC; if (!catNew.hidden) catNew.focus(); });
    const catWrap = h('div', { class: 'stack' }, catSel, catNew);
    f.cat = { get value() { return catSel.value === NEWC ? catNew.value : catSel.value; } };
    const staff = new Set(svc.id ? state.technicians.filter(t => state.techServices.get(t.id)?.has(svc.id)).map(t => t.id) : []);
    const staffBox = h('div', { class: 'daychecks' }, state.technicians.filter(t => t.active).map(t => { const b = h('input', { type: 'checkbox', checked: staff.has(t.id), onchange: () => (b.checked ? staff.add(t.id) : staff.delete(t.id)) }); return h('label', { class: 'check' }, b, t.name); }));
    modal(svc.id ? `Edit ${svc.name}` : 'New service', h('div', {}, h('div', { class: 'grid2' }, field('Code', f.code), field('Name', f.name), field('Category', catWrap), field('Duration (minutes)', f.dur), field('Salon (IS) price', f.pis), field('Home (HS) price', f.phs)),
      field('Price type', f.type), field('Technicians who can do it', staffBox), h('label', { class: 'check' }, f.active, ' Active (shown when booking)')), async () => {
      if (!f.code.value.trim() || !f.name.value.trim() || (f.pis.value === '' && f.phs.value === '')) { toast('Code, name and at least one price (salon or home) are required', 'error'); return false; }
      return guard(async () => {
        const row = { code: f.code.value.trim().toUpperCase(), name: f.name.value.trim(), category: f.cat.value.trim() || 'General', duration_mins: Math.max(5, num(f.dur, 30)),
          price_is: f.pis.value === '' ? null : num(f.pis), price_hs: f.phs.value === '' ? null : num(f.phs), price_type: f.type.value, active: f.active.checked };
        if (svc.id) row.id = svc.id;
        const saved = await saveService(row);
        await setTechServices(saved.id, [...staff]);
      }, 'Service saved');
    });
  }
  let svcCat = 'All', svcTerm = '';
  function servicesTab() {
    const cats = categoriesOf(state.services);
    if (svcCat !== 'All' && !cats.includes(svcCat)) svcCat = 'All';
    const body = h('div', {});
    const chips = h('div', {});
    const draw = () => {
      setKids(chips, categoryChips(cats, svcCat, c => { svcCat = c; draw(); }));
      const t = svcTerm.trim().toLowerCase();
      const list = state.services.filter(s => (svcCat === 'All' || s.category === svcCat) && (!t || `${s.name} ${s.code} ${s.category}`.toLowerCase().includes(t)));
      const rows = list.map(s => h('tr', { class: s.active ? '' : 'muted' }, h('td', {}, s.code), h('td', {}, s.name, s.active ? null : h('span', { class: 'pill' }, 'inactive')), h('td', {}, s.category), h('td', { class: 'num' }, s.duration_mins),
        h('td', { class: 'num' }, priceCell(s, 'price_is')), h('td', { class: 'num' }, priceCell(s, 'price_hs')),
        h('td', {}, state.technicians.filter(t2 => state.techServices.get(t2.id)?.has(s.id)).map(t2 => t2.name).join(', ') || h('span', { class: 'error' }, 'nobody')), h('td', {}, canEdit ? h('button', { class: 'btn small', type: 'button', onclick: () => serviceDialog(s) }, 'Edit') : null)));
      setKids(body, h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Code', 'Service', 'Category', 'Min', 'IS price', 'HS price', 'Done by', ''].map((t2, i) => h('th', { class: i === 3 || i === 4 || i === 5 ? 'num' : '' }, t2)))), h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { colspan: 8, class: 'muted' }, 'No services here.'))))));
    };
    const search = h('input', { type: 'search', placeholder: 'Search services…', 'aria-label': 'Search services', value: svcTerm, oninput: e => { svcTerm = e.target.value; draw(); } });
    draw();
    return h('section', { class: 'card' }, h('div', { class: 'row gap spread' }, h('h3', {}, `Services (${state.services.length})`), addBtn('+ New service', () => serviceDialog())),
      search, chips, body);
  }

  // ---------------- combos ----------------
  function comboDialog(c = {}) {
    const f = { code: h('input', { type: 'text', value: c.code || '', placeholder: 'e.g. CMB-001' }), name: h('input', { type: 'text', value: c.name || '' }),
      pis: h('input', { type: 'number', min: 0, step: '0.5', value: c.price_is ?? '', placeholder: 'blank = not offered in the salon' }), phs: h('input', { type: 'number', min: 0, step: '0.5', value: c.price_hs ?? '', placeholder: 'blank = not at home' }), active: h('input', { type: 'checkbox', checked: c.active !== false }) };
    const items = c.id ? state.comboItems.filter(i => i.combo_id === c.id).sort((a, b) => a.position - b.position).map(i => i.service_id) : [];
    const list = h('div', { class: 'stack' });
    const drawItems = () => setKids(list, items.map((sid, i) => h('div', { class: 'row gap' }, h('div', { style: 'flex:1' }, h('select', { onchange: e => { items[i] = e.target.value; } }, state.services.filter(s => s.active || s.id === sid).map(s => h('option', { value: s.id, selected: s.id === sid }, `${s.code} · ${s.name}`)))),
      h('button', { class: 'btn small danger-ghost', type: 'button', onclick: async () => { if (await confirmDialog('Remove this service from the combo?', 'Remove', true)) { items.splice(i, 1); drawItems(); } } }, 'Remove'))),
      h('button', { class: 'btn small', type: 'button', onclick: () => { items.push(state.services.find(s => s.active)?.id); drawItems(); } }, '+ Add a service to the combo'));
    drawItems();
    modal(c.id ? `Edit ${c.name}` : 'New combo', h('div', {}, h('div', { class: 'grid2' }, field('Code', f.code), field('Name', f.name), field('Salon (IS) price', f.pis), field('Home (HS) price', f.phs)),
      h('p', { class: 'hint' }, 'The combo price is split between the services in proportion to their normal prices, so each technician’s share is clear.'), field('Services in the combo', list), h('label', { class: 'check' }, f.active, ' Active')), async () => {
      if (!f.code.value.trim() || !f.name.value.trim() || (f.pis.value === '' && f.phs.value === '') || items.length < 2) { toast('Code, name, a price and at least two services are required', 'error'); return false; }
      return guard(async () => {
        const row = { code: f.code.value.trim().toUpperCase(), name: f.name.value.trim(), price_is: f.pis.value === '' ? null : num(f.pis), price_hs: f.phs.value === '' ? null : num(f.phs), active: f.active.checked }; if (c.id) row.id = c.id;
        await saveCombo(row, items);
      }, 'Combo saved');
    });
  }
  function combosTab() {
    const rows = state.combos.map(c => h('tr', { class: c.active ? '' : 'muted' }, h('td', {}, c.code), h('td', {}, c.name), h('td', {}, state.comboItems.filter(i => i.combo_id === c.id).sort((a, b) => a.position - b.position).map(i => state.services.find(s => s.id === i.service_id)?.name).join(' + ')),
      h('td', { class: 'num' }, priceCell(c, 'price_is')), h('td', { class: 'num' }, priceCell(c, 'price_hs')), h('td', {}, canEdit ? h('button', { class: 'btn small', type: 'button', onclick: () => comboDialog(c) }, 'Edit') : null)));
    return h('section', { class: 'card' }, h('div', { class: 'row gap spread' }, h('h3', {}, 'Combos'), addBtn('+ New combo', () => comboDialog())),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Code', 'Combo', 'Services', 'IS price', 'HS price', ''].map((t, i) => h('th', { class: i === 3 || i === 4 ? 'num' : '' }, t)))), h('tbody', {}, rows.length ? rows : [h('tr', {}, h('td', { colspan: 6, class: 'muted' }, 'No combos yet'))]))));
  }

  // ---------------- technicians ----------------
  // Search + tick list for the services a technician can do (ticks are kept while searching)
  function skillPicker(list, picked) {
    const q = h('input', { type: 'search', placeholder: 'Search services…', 'aria-label': 'Search services' });
    const count = h('span', { class: 'muted small' });
    const box = h('div', { class: 'skill-list' });
    const sel = h('div', { class: 'skill-sel' });
    const byId = new Map(list.map(x => [x.id, x]));
    function drawSel() {
      count.textContent = `${picked.size} of ${list.length} selected`;
      const items = [...picked].map(id => byId.get(id)).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
      setKids(sel, items.length ? [h('div', { class: 'skill-sel-h' }, 'Selected', h('button', { type: 'button', class: 'linkbtn', onclick: async () => { if (await confirmDialog(`Clear all ${picked.size} selected services?`, 'Clear all', true)) { picked.clear(); draw(); } } }, 'Clear all')),
        h('div', { class: 'skill-chips' }, items.map(x => h('button', { type: 'button', class: 'skill-chip', title: 'Remove', onclick: () => { picked.delete(x.id); draw(); } }, x.name, h('span', { 'aria-hidden': 'true' }, ' ✕'))))] : [h('p', { class: 'hint' }, 'Nothing selected yet. Search and tick services below.')]);
    }
    const norm = x => x.toLowerCase();
    const visible = () => list.filter(s => !q.value.trim() || norm(`${s.name} ${s.code} ${s.category}`).includes(norm(q.value.trim())));
    function draw() {
      const vis = visible(), cats = new Map();
      vis.forEach(sv => { if (!cats.has(sv.category)) cats.set(sv.category, []); cats.get(sv.category).push(sv); });
      drawSel();
      setKids(box, vis.length ? [...cats].map(([cat, items]) => h('div', { class: 'skill-cat' },
        h('div', { class: 'skill-cat-h' }, cat, h('button', { type: 'button', class: 'linkbtn', onclick: () => { const all = items.every(i => picked.has(i.id)); items.forEach(i => (all ? picked.delete(i.id) : picked.add(i.id))); draw(); } }, items.every(i => picked.has(i.id)) ? 'Clear' : 'Select all')),
        items.map(sv => { const c = h('input', { type: 'checkbox', checked: picked.has(sv.id), onchange: () => { if (c.checked) picked.add(sv.id); else picked.delete(sv.id); drawSel(); } }); return h('label', { class: 'check' }, c, h('span', {}, sv.name, h('span', { class: 'muted small' }, ` ${sv.code}`))); })))
        : [h('p', { class: 'hint' }, 'No services match.')]);
    }
    q.addEventListener('input', draw);
    draw();
    return h('div', { class: 'stack' }, sel, q,
      h('div', { class: 'row gap spread' }, count, h('span', {},
        h('button', { type: 'button', class: 'linkbtn', onclick: () => { visible().forEach(i => picked.add(i.id)); draw(); } }, 'Select all shown'), ' · ',
        h('button', { type: 'button', class: 'linkbtn', onclick: () => { visible().forEach(i => picked.delete(i.id)); draw(); } }, 'Clear shown'))),
      box);
  }

  function techDialog(t = {}) {
    const r = t.id ? rule(t.id) : null;
    const f = { name: h('input', { type: 'text', value: t.name || '' }), spec: h('input', { type: 'text', value: t.specialization || '', placeholder: 'e.g. Nails, hair colour' }),
      home: h('input', { type: 'checkbox', checked: !!t.does_home }), active: h('input', { type: 'checkbox', checked: t.active !== false }),
      quota: h('input', { type: 'number', min: 0, step: '10', value: r?.daily_quota ?? t.daily_quota ?? 0 }), rate: h('input', { type: 'number', min: 0, max: 100, step: '0.1', value: r ? +(r.rate * 100).toFixed(2) : 10 }),
      from: h('input', { type: 'date', value: todayKey() }) };
    const days = new Set(t.working_days || [0, 1, 2, 3, 4, 5, 6]);
    const skills = new Set(t.id ? [...(state.techServices.get(t.id) || [])] : []);
    const skillBox = skillPicker(state.services.filter(s => s.active), skills);
    // a technician must have a login: pick one that has no technician record yet
    const myLogin = t.id ? S.logins.find(p => p.technician_id === t.id) : null;
    const freeLogins = S.logins.filter(p => p.role === 'technician' && p.active && !p.technician_id);
    const loginSel = h('select', {}, h('option', { value: '' }, freeLogins.length ? 'Choose a login…' : 'No technician logins waiting'), ...freeLogins.map(p => h('option', { value: p.user_id }, p.full_name || p.email)));
    const pickedLogin = () => freeLogins.find(p => p.user_id === loginSel.value) || null;
    if (!t.id) { f.name.readOnly = true; f.name.placeholder = 'Taken from the login'; }
    loginSel.addEventListener('change', () => { if (!t.id) f.name.value = pickedLogin()?.full_name || ''; });
    const loginBox = myLogin
      ? h('p', {}, h('strong', {}, myLogin.full_name || myLogin.email), h('span', { class: 'muted' }, ' · signs in with this login'))
      : h('div', { class: 'stack' }, loginSel, !freeLogins.length ? h('p', { class: 'hint' }, 'Create the login first: Staff → New login with the role Technician. Then come back here and pick it.', ' ', h('a', { href: '#/staff', onclick: () => closeDlg() }, 'Go to Staff')) : (t.id ? h('p', { class: 'hint' }, 'This technician has no login yet. Pick one to link it.') : null));
    let closeDlg = () => {};
    const removeBtn = t.id && canEdit ? h('button', { type: 'button', class: 'btn danger-ghost', onclick: async () => {
      if (!await confirmDialog(`Remove ${t.name} from the salon? This cannot be undone.`, 'Remove technician', true)) return;
      try { await deleteTechnician(t.id); toast(`${t.name} removed`, 'success'); closeDlg(); await refresh(); }
      catch (e) {
        if (e && (e.code === '23503' || /foreign key|violates/i.test(e.message || ''))) {
          if (await confirmDialog(`${t.name} has bookings or a login linked, so removing would lose that history. Make ${t.name} inactive instead? Inactive technicians can no longer be booked and are hidden from the roster.`, 'Make inactive', true)) {
            try { await setTechnicianActive(t.id, false); toast(`${t.name} is now inactive`, 'success'); closeDlg(); await refresh(); } catch (e2) { toast(errMsg(e2), 'error'); }
          }
        } else toast(errMsg(e), 'error');
      } } }, 'Remove technician') : null;
    closeDlg = modal(t.id ? `Edit ${t.name}` : 'New technician', h('div', {}, field('Staff login', loginBox), h('div', { class: 'grid2' }, field('Name', f.name), field('Speciality', f.spec)), field('Works on', dayChecks(days, (i, on) => (on ? days.add(i) : days.delete(i)))),
      h('div', {}, h('label', { class: 'check' }, f.home, ' Can do home service'), h('label', { class: 'check' }, f.active, ' Active')),
      h('h4', {}, 'Commission'), h('p', { class: 'hint' }, 'Once the daily quota is reached, the rate applies to the whole day’s total (before VAT). Changes apply from the date below and never rewrite earlier days.'),
      h('div', { class: 'grid3' }, field('Daily quota (AED)', f.quota), field('Commission rate (%)', f.rate), field('Applies from', f.from)), field('Services they can do', skillBox), removeBtn ? h('div', { class: 'danger-zone' }, h('h4', {}, 'Remove'), h('p', { class: 'hint' }, 'To stop booking someone temporarily, untick Active or use the Roster instead.'), removeBtn) : null), async () => {
      if (!t.id && !pickedLogin()) { toast(freeLogins.length ? 'Choose the staff login for this technician' : 'Create the technician’s login in Staff first', 'error'); return false; }
      if (!f.name.value.trim()) { toast('Name is required', 'error'); return false; }
      return guard(async () => {
        const row = { name: f.name.value.trim(), specialization: f.spec.value.trim() || null, working_days: [...days].sort(), does_home: f.home.checked, active: f.active.checked, daily_quota: num(f.quota) }; if (t.id) row.id = t.id;
        const saved = await saveTechnician(row);
        await setTechServices(saved.id, [...skills]);
        if (pickedLogin() && !myLogin) await linkTechnicianLogin(pickedLogin().user_id, saved.id);
        const q = num(f.quota), pr = num(f.rate) / 100;
        if (!r || Number(r.daily_quota) !== q || Math.abs(Number(r.rate) - pr) > 1e-9) await addCommissionRule({ technician_id: saved.id, effective_from: f.from.value || todayKey(), daily_quota: q, rate: pr });
      }, 'Technician saved');
    });
  }
  function teamTab() {
    const rows = state.technicians.map(t => { const r = rule(t.id); return h('tr', { class: t.active ? '' : 'muted' }, h('td', {}, t.name, t.active ? null : h('span', { class: 'pill' }, 'inactive')), h('td', {}, S.logins.find(p => p.technician_id === t.id) ? 'Linked' : h('span', { class: 'flag' }, 'No login yet')), h('td', {}, t.specialization || ''),
      h('td', {}, (t.working_days || []).map(d => WEEKDAYS[d]).join(' ')), h('td', {}, t.does_home ? 'Yes' : '—'), h('td', { class: 'num' }, r ? money(r.daily_quota, 0) : '—'), h('td', { class: 'num' }, r ? `${+(r.rate * 100).toFixed(2)}%` : '—'),
      h('td', { class: 'num' }, (state.techServices.get(t.id)?.size || 0)), h('td', {}, canEdit ? h('button', { class: 'btn small', type: 'button', onclick: () => techDialog(t) }, 'Edit') : null)); });
    return h('section', { class: 'card' }, h('div', { class: 'row gap spread' }, h('h3', {}, 'Technicians'), addBtn('+ New technician', () => techDialog())),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Name', 'Login', 'Speciality', 'Works', 'Home', 'Daily quota', 'Rate', 'Services', ''].map((t, i) => h('th', { class: i >= 5 && i <= 7 ? 'num' : '' }, t)))), h('tbody', {}, rows))));
  }

  // ---------------- targets ----------------
  function targetsTab() {
    const cur = S.targets.filter(t => t.effective_from <= todayKey())[0];
    const f = { target: h('input', { type: 'number', min: 0, step: '100', value: cur?.daily_target ?? 0 }), pct: h('input', { type: 'number', min: 0, max: 100, step: '0.1', value: cur ? +(cur.reception_pct * 100).toFixed(2) : 1 }), from: h('input', { type: 'date', value: todayKey() }) };
    return h('section', { class: 'card' }, h('h3', {}, 'Salon daily target'),
      h('p', { class: 'hint' }, 'When the salon’s revenue for the day (before VAT) reaches the target, every receptionist on shift earns this percentage of the day’s revenue.'),
      cur ? h('p', {}, `Now: ${money(cur.daily_target, 0)} a day · ${+(cur.reception_pct * 100).toFixed(2)}% each`) : h('p', { class: 'hint' }, 'No target set.'),
      canEdit ? h('div', {}, h('div', { class: 'grid3' }, field('Daily target (AED)', f.target), field('Reception share (%)', f.pct), field('Applies from', f.from)),
        h('button', { class: 'btn primary', type: 'button', onclick: () => guard(() => addSalonTarget({ effective_from: f.from.value || todayKey(), daily_target: num(f.target), reception_pct: num(f.pct) / 100 }), 'Target saved') }, 'Save target')) : null,
      S.targets.length > 1 ? h('details', {}, h('summary', {}, 'History'), h('table', { class: 'tbl plain' }, h('tbody', {}, S.targets.map(t => h('tr', {}, h('td', {}, t.effective_from), h('td', { class: 'num' }, money(t.daily_target, 0)), h('td', { class: 'num' }, `${+(t.reception_pct * 100).toFixed(2)}%`)))))) : null);
  }

  // ---------------- areas ----------------
  function areaDialog(a = {}) {
    const f = { name: h('input', { type: 'text', value: a.name || '' }), mins: h('input', { type: 'number', min: 0, step: 5, value: a.travel_mins ?? 30 }), active: h('input', { type: 'checkbox', checked: a.active !== false }) };
    modal(a.id ? `Edit ${a.name}` : 'New area', h('div', {}, field('Area', f.name), field('Travel time each way (minutes)', f.mins, 'The technician’s calendar is blocked for this time before and after a home service.'), h('label', { class: 'check' }, f.active, ' Active')), async () => {
      if (!f.name.value.trim()) { toast('Area name is required', 'error'); return false; }
      return guard(() => saveArea({ ...(a.id ? { id: a.id } : {}), name: f.name.value.trim(), travel_mins: Math.max(0, num(f.mins)), active: f.active.checked }), 'Area saved');
    });
  }
  function areasTab() {
    return h('section', { class: 'card' }, h('div', { class: 'row gap spread' }, h('h3', {}, 'Home-service areas'), addBtn('+ New area', () => areaDialog())),
      h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Area', 'Travel each way', ''].map((t, i) => h('th', { class: i === 1 ? 'num' : '' }, t)))),
        h('tbody', {}, state.areas.map(a => h('tr', { class: a.active ? '' : 'muted' }, h('td', {}, a.name, a.active ? null : h('span', { class: 'pill' }, 'inactive')), h('td', { class: 'num' }, `${a.travel_mins} min`), h('td', {}, canEdit ? h('button', { class: 'btn small', type: 'button', onclick: () => areaDialog(a) }, 'Edit') : null))))));
  }

  // ---------------- salon ----------------
  function salonTab() {
    const s = state.settings, closed = new Set(s.closed_weekdays || []);
    const f = { name: h('input', { type: 'text', value: s.salon_name }), trn: h('input', { type: 'text', value: s.trn || '' }), open: h('input', { type: 'time', value: s.open_time.slice(0, 5) }), close: h('input', { type: 'time', value: s.close_time.slice(0, 5) }),
      slot: h('select', {}, [10, 15, 20, 30, 60].map(n => h('option', { value: n, selected: n === s.slot_minutes }, `${n} min`))), buffer: h('input', { type: 'number', min: 0, step: 5, value: s.buffer_minutes }),
      vat: h('input', { type: 'number', min: 0, max: 100, step: '0.1', value: +(Number(s.vat_rate) * 100).toFixed(2) }), cap: h('input', { type: 'number', min: 0, max: 100, step: '1', value: +(Number(s.discount_cap) * 100).toFixed(1) }),
      late: h('input', { type: 'number', min: 0, max: 48, value: s.late_change_hours }), backup: h('select', {}, WEEKDAYS.map((d, i) => h('option', { value: i, selected: i === s.backup_weekday }, d))),
      afterDisc: h('input', { type: 'checkbox', checked: !!s.commission_after_discount }),
      extras: h('select', {}, h('option', { value: 'confirm', selected: s.extras_need_confirmation !== false }, 'Reception must confirm each one (recommended)'), h('option', { value: 'now', selected: s.extras_need_confirmation === false }, 'Count immediately; reception reviews and can reject')),
      dreasons: h('textarea', { rows: 5 }, (s.discount_reasons || []).join('\n')), preasons: h('textarea', { rows: 5 }, (s.price_reasons || []).join('\n')) };
    f.dreasons.value = (s.discount_reasons || []).join('\n'); f.preasons.value = (s.price_reasons || []).join('\n');
    const lines = el => el.value.split('\n').map(x => x.trim()).filter(Boolean);
    return h('section', { class: 'card' }, h('h3', {}, 'Salon settings'),
      h('div', { class: 'grid3' }, field('Salon name', f.name), field('Tax registration no. (TRN)', f.trn), field('VAT %', f.vat), field('Opens', f.open), field('Closes', f.close), field('Booking time step', f.slot),
        field('Cleaning buffer between clients (min)', f.buffer), field('Maximum discount (% of subtotal)', f.cap), field('Flag changes within (hours of the start)', f.late), field('Weekly backup reminder on', f.backup)),
      field('Closed days', dayChecks(closed, (i, on) => (on ? closed.add(i) : closed.delete(i)))),
      field('Extra services reported by technicians', f.extras),
      h('p', { class: 'hint' }, 'Reception can always add extras themselves. This only decides what happens when a technician adds one.'),
      h('label', { class: 'check' }, f.afterDisc, ' Calculate commission after discounts (off = on the price before the discount)'),
      h('div', { class: 'grid2' }, field('Discount reasons (one per line)', f.dreasons), field('Price-change reasons (one per line)', f.preasons)),
      canEdit ? h('button', { class: 'btn primary', type: 'button', onclick: () => {
        if (f.open.value >= f.close.value) { toast('Closing time must be after opening time', 'error'); return; }
        guard(() => saveSettings({ salon_name: f.name.value.trim() || 'Salon', trn: f.trn.value.trim() || null, open_time: f.open.value, close_time: f.close.value, slot_minutes: num(f.slot, 30), buffer_minutes: Math.max(0, num(f.buffer)),
          vat_rate: Math.max(0, num(f.vat)) / 100, discount_cap: Math.min(1, Math.max(0, num(f.cap)) / 100), late_change_hours: Math.max(0, num(f.late)), backup_weekday: num(f.backup), closed_weekdays: [...closed],
          commission_after_discount: f.afterDisc.checked, extras_need_confirmation: f.extras.value !== 'now', discount_reasons: lines(f.dreasons), price_reasons: lines(f.preasons) }), 'Settings saved');
      } }, 'Save settings') : null);
  }

  function draw() {
    tabs.replaceChildren(...TABS.map(([k, l]) => h('button', { class: `seg${S.tab === k ? ' active' : ''}`, type: 'button', role: 'tab', onclick: () => { S.tab = k; draw(); } }, l)));
    setKids(body, !canEdit ? h('p', { class: 'hint' }, 'View only — the manager changes these.') : null, { services: servicesTab, combos: combosTab, team: teamTab, targets: targetsTab, areas: areasTab, salon: salonTab }[S.tab]());
  }
  root.replaceChildren(h('h2', { class: 'view-title' }, 'Setup'), h('div', { class: 'no-print', style: 'overflow-x:auto' }, tabs), body);
  await refresh();
  return {};
}
