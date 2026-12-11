import {
  state, saveSettings, saveService, saveTechnician, setTechServices, loadReference,
} from '../store.js?v=202612111840';
import { h, toast, errMsg, openModal } from '../ui.js?v=202612111840';
import { WEEKDAYS } from '../logic.js?v=202612111840';

// Manager-only: salon hours, service menu and prices, technicians and their skills
export async function mount(root) {
  const page = h('div', { class: 'stack' });
  const refresh = async () => { await loadReference(); draw(); };
  const guard = async (fn, msg) => { try { await fn(); if (msg) toast(msg, 'success'); await refresh(); } catch (e) { toast(errMsg(e), 'error'); } };

  const dayChecks = (selected, onChange) => h('div', { class: 'daychecks' }, WEEKDAYS.map((d, i) => {
    const box = h('input', { type: 'checkbox', checked: selected.includes(i), 'aria-label': d, onchange: () => onChange(i, box.checked) });
    return h('label', { class: 'check' }, box, d);
  }));

  // ---- salon settings ----
  function settingsCard() {
    const s = state.settings;
    const closed = new Set(s.closed_weekdays || []);
    const f = {
      name: h('input', { type: 'text', value: s.salon_name }),
      trn: h('input', { type: 'text', value: s.trn || '', placeholder: 'Shown on invoices' }),
      open: h('input', { type: 'time', value: s.open_time.slice(0, 5) }),
      close: h('input', { type: 'time', value: s.close_time.slice(0, 5) }),
      slot: h('select', {}, ...[10, 15, 20, 30, 60].map(n => h('option', { value: n }, `${n} min`))),
      buffer: h('input', { type: 'number', min: 0, step: 5, value: s.buffer_minutes }),
      vat: h('input', { type: 'number', min: 0, max: 100, step: '0.1', value: Number(s.vat_rate) * 100 }),
    };
    f.slot.value = String(s.slot_minutes);
    const fld = (l, el) => h('label', { class: 'field' }, h('span', {}, l), el);
    return h('section', { class: 'card' },
      h('h3', {}, 'Salon settings'),
      h('div', { class: 'grid3' }, fld('Salon name', f.name), fld('Tax registration no. (TRN)', f.trn), fld('VAT %', f.vat),
        fld('Opens', f.open), fld('Closes', f.close), fld('Booking time step', f.slot), fld('Cleaning buffer between clients (min)', f.buffer)),
      h('div', { class: 'field' }, h('span', {}, 'Closed days'), dayChecks([...closed], (i, on) => { on ? closed.add(i) : closed.delete(i); })),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => {
        if (f.open.value >= f.close.value) { toast('Closing time must be after opening time', 'error'); return; }
        guard(() => saveSettings({
          salon_name: f.name.value.trim() || 'Salon', trn: f.trn.value.trim() || null, open_time: f.open.value, close_time: f.close.value,
          slot_minutes: Number(f.slot.value), buffer_minutes: Math.max(0, Number(f.buffer.value) || 0),
          vat_rate: Math.max(0, Number(f.vat.value) || 0) / 100, closed_weekdays: [...closed],
        }), 'Settings saved');
      } }, 'Save settings')));
  }

  // ---- services ----
  function serviceRow(svc) {
    const isNew = !svc.id;
    const r = {
      name: h('input', { type: 'text', value: svc.name || '', placeholder: 'Service name' }),
      cat: h('input', { type: 'text', value: svc.category || '', placeholder: 'Category', list: 'cats' }),
      dur: h('input', { type: 'number', min: 5, step: 5, value: svc.duration_mins ?? 30 }),
      price: h('input', { type: 'number', min: 0, step: '0.5', value: svc.price ?? 0 }),
      active: h('input', { type: 'checkbox', checked: svc.active !== false, 'aria-label': 'Active' }),
    };
    return h('tr', {},
      h('td', {}, r.name), h('td', {}, r.cat), h('td', {}, r.dur), h('td', {}, r.price), h('td', { class: 'c' }, r.active),
      h('td', {}, h('button', { class: 'btn small', onclick: () => {
        if (!r.name.value.trim()) { toast('Service name is required', 'error'); return; }
        if (!(Number(r.dur.value) > 0)) { toast('Duration must be above 0', 'error'); return; }
        const row = { name: r.name.value.trim(), category: r.cat.value.trim() || 'General', duration_mins: Number(r.dur.value), price: Number(r.price.value) || 0, active: r.active.checked };
        if (!isNew) row.id = svc.id;
        guard(() => saveService(row), isNew ? 'Service added' : 'Service saved');
      } }, isNew ? 'Add' : 'Save')));
  }
  function servicesCard() {
    const cats = [...new Set(state.services.map(s => s.category))];
    return h('section', { class: 'card' },
      h('h3', {}, 'Services & prices'),
      h('p', { class: 'hint' }, 'Services are never deleted so past invoices stay intact — untick Active to hide one from new bookings.'),
      h('datalist', { id: 'cats' }, cats.map(c => h('option', { value: c }))),
      h('div', { class: 'table-wrap' }, h('table', { class: 'tbl edit' },
        h('thead', {}, h('tr', {}, ['Service', 'Category', 'Minutes', 'Price (AED)', 'Active', ''].map(t => h('th', {}, t)))),
        h('tbody', {}, serviceRow({}), ...state.services.map(serviceRow)))));
  }

  // ---- technicians ----
  function techRow(t) {
    const isNew = !t.id;
    const days = new Set(t.working_days ?? [0, 1, 2, 3, 4, 5, 6]);
    const r = {
      name: h('input', { type: 'text', value: t.name || '', placeholder: 'Technician name' }),
      spec: h('input', { type: 'text', value: t.specialization || '', placeholder: 'Specialisation' }),
      active: h('input', { type: 'checkbox', checked: t.active !== false, 'aria-label': 'Active' }),
    };
    return h('tr', {},
      h('td', {}, r.name), h('td', {}, r.spec),
      h('td', {}, dayChecks([...days], (i, on) => { on ? days.add(i) : days.delete(i); })),
      h('td', { class: 'c' }, r.active),
      h('td', { class: 'nowrap' },
        h('button', { class: 'btn small', onclick: () => {
          if (!r.name.value.trim()) { toast('Name is required', 'error'); return; }
          const row = { name: r.name.value.trim(), specialization: r.spec.value.trim() || null, working_days: [...days].sort(), active: r.active.checked };
          if (!isNew) row.id = t.id;
          guard(() => saveTechnician(row), isNew ? 'Technician added' : 'Technician saved');
        } }, isNew ? 'Add' : 'Save'),
        !isNew ? h('button', { class: 'btn small', onclick: () => skillsDialog(t) }, `Skills (${state.techServices.get(t.id)?.size || 0})`) : null));
  }
  function skillsDialog(t) {
    const chosen = new Set(state.techServices.get(t.id) || []);
    const byCat = new Map();
    state.services.filter(s => s.active).forEach(s => { if (!byCat.has(s.category)) byCat.set(s.category, []); byCat.get(s.category).push(s); });
    openModal(`${t.name} — services they can perform`, h('div', { class: 'stack' },
      h('p', { class: 'hint' }, 'Auto-assign only offers a technician for services ticked here.'),
      ...[...byCat].map(([cat, list]) => h('fieldset', {}, h('legend', {}, cat),
        list.map(s => { const box = h('input', { type: 'checkbox', checked: chosen.has(s.id), onchange: () => { box.checked ? chosen.add(s.id) : chosen.delete(s.id); } }); return h('label', { class: 'check' }, box, s.name); })))),
    [{ label: 'Save skills', class: 'primary', onClick: async close => { await setTechServices(t.id, [...chosen]); toast('Skills saved', 'success'); close(); await refresh(); } }]);
  }
  function techsCard() {
    return h('section', { class: 'card' },
      h('h3', {}, 'Technicians'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'tbl edit' },
        h('thead', {}, h('tr', {}, ['Name', 'Specialisation', 'Working days', 'Active', ''].map(t => h('th', {}, t)))),
        h('tbody', {}, techRow({}), ...state.technicians.map(techRow)))),
      h('p', { class: 'hint' }, 'Staff logins are created in the Supabase dashboard (Authentication → Users) and linked to a role — see the README.'));
  }

  function draw() { page.replaceChildren(settingsCard(), servicesCard(), techsCard()); }

  root.replaceChildren(h('h2', { class: 'view-title' }, 'Setup'), page);
  draw();
  return {};
}
