import { state, fetchStaff, staffAdmin } from '../store.js?v=202612112142';
import { h, toast, errMsg, openModal, setKids, confirmDialog } from '../ui.js?v=202612112142';
import { WEEKDAYS, fmtDateTime } from '../logic.js?v=202612112142';

const ROLE_LABEL = { reception: 'Reception', technician: 'Technician', manager: 'Manager', owner: 'Owner' };
const field = (l, el, hint) => h('label', { class: 'field' }, h('span', {}, l), el, hint ? h('small', { class: 'muted' }, hint) : null);
// 12 characters from an unambiguous alphabet; shown once to the manager, never stored or sent to Claude
function generatePassword() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; const r = new Uint32Array(12); crypto.getRandomValues(r);
  return [...r].map(n => a[n % a.length]).join('');
}

// Manager: who can sign in, and as what. Runs through the staff-admin Edge Function (the service key never reaches the browser).
export async function mount(root) {
  const body = h('div', { class: 'stack' });
  const S = { staff: [], error: null };

  async function load() {
    try {
      const res = await staffAdmin('list');
      S.staff = res.staff.sort((a, b) => (a.full_name || a.email).localeCompare(b.full_name || b.email)); S.error = null;
    } catch (e) {
      // fall back to the profile list so the screen is still useful before the function is deployed
      S.error = errMsg(e);
      try { S.staff = (await fetchStaff()).map(p => ({ ...p, email: '' })); } catch { S.staff = []; }
    }
    draw();
  }

  function passwordBox(initial = '') {
    const pw = h('input', { type: 'text', value: initial, autocomplete: 'off', placeholder: 'At least 10 characters' });
    return { pw, el: h('div', { class: 'row gap' }, h('div', { style: 'flex:1' }, pw), h('button', { class: 'btn small', type: 'button', onclick: () => { pw.value = generatePassword(); } }, 'Generate')) };
  }

  function staffDialog(p = null) {
    const isNew = !p;
    const f = { name: h('input', { type: 'text', value: p?.full_name || '' }), email: h('input', { type: 'email', value: p?.email || '', disabled: !isNew, autocomplete: 'off' }),
      role: h('select', {}, Object.entries(ROLE_LABEL).map(([k, l]) => h('option', { value: k, selected: p?.role === k }, l))),
      active: h('input', { type: 'checkbox', checked: p ? p.active !== false : true }) };
    const pwb = passwordBox();
    const days = new Set(p?.working_days || [0, 1, 2, 3, 4, 5, 6]);
    const dayBox = h('div', { class: 'daychecks' }, WEEKDAYS.map((d, i) => { const b = h('input', { type: 'checkbox', checked: days.has(i), onchange: () => (b.checked ? days.add(i) : days.delete(i)) }); return h('label', { class: 'check' }, b, d); }));
    const linked = p?.technician_id ? state.technicians.find(t => t.id === p.technician_id) : null;
    const techField = h('p', { class: 'hint' }, linked ? `Linked technician: ${linked.name}.` : 'After saving, add this person in Setup → Technicians (pick this login there) to set their services, days and commission.'),
     dayField = field('Works on', dayBox, 'Used for the reception share of the salon target');
    const sync = () => { techField.hidden = f.role.value !== 'technician'; dayField.hidden = f.role.value !== 'reception'; };
    f.role.addEventListener('change', sync); sync();
    openModal(isNew ? 'New staff login' : `Edit ${p.full_name || p.email}`, h('div', {},
      h('div', { class: 'grid2' }, field('Full name', f.name), field('Email (used to sign in)', f.email)), field('Role', f.role), techField, dayField,
      isNew ? field('Password', pwb.el, 'Give it to the person yourself. It is not stored anywhere you can read later, and they can ask you to reset it.') : null,
      isNew ? null : h('label', { class: 'check' }, f.active, ' Can sign in')),
      [{ label: isNew ? 'Create login' : 'Save', class: 'primary', onClick: async close => {
        try {
          const base = { full_name: f.name.value.trim(), role: f.role.value, technician_id: p?.technician_id || null, working_days: [...days].sort() };
          if (isNew) { await staffAdmin('create', { ...base, email: f.email.value.trim(), password: pwb.pw.value }); toast('Login created — pass the password to them in person', 'success'); }
          else { await staffAdmin('update', { ...base, user_id: p.user_id, active: f.active.checked }); toast('Saved', 'success'); }
          close(); load();
        } catch (e) { toast(errMsg(e), 'error'); }
      } }]);
  }

  async function removeLogin(p) {
    const who = p.full_name || p.email;
    if (!await confirmDialog(`Remove the login for ${who}? They will no longer be able to sign in and this cannot be undone. Past bookings, tips and sign-offs stay, but will no longer show their name. To only stop them signing in for now, use Edit and untick “Can sign in” instead.`, 'Remove login', true)) return;
    try { await staffAdmin('delete', { user_id: p.user_id }); toast(`Login for ${who} removed`, 'success'); load(); } catch (e) { toast(errMsg(e), 'error'); }
  }

  function passwordDialog(p) {
    const pwb = passwordBox();
    openModal(`New password for ${p.full_name || p.email}`, h('div', {}, field('New password', pwb.el, 'They will use this the next time they sign in.')),
      [{ label: 'Set password', class: 'primary', onClick: async close => { try { await staffAdmin('set_password', { user_id: p.user_id, password: pwb.pw.value }); toast('Password changed', 'success'); close(); } catch (e) { toast(errMsg(e), 'error'); } } }]);
  }

  function draw() {
    setKids(body,
      S.error ? h('div', { class: 'banner' }, h('span', {}, `Account management is not switched on yet (${S.error}). Follow “Staff accounts” in the go-live guide to deploy it. Roles shown below come from the database.`)) : null,
      h('section', { class: 'card' }, h('div', { class: 'row gap spread' }, h('h3', {}, 'Staff logins'), h('button', { class: 'btn small primary', type: 'button', disabled: !!S.error, onclick: () => staffDialog() }, '+ New login')),
        h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Name', 'Email', 'Role', 'Technician', 'Last sign-in', 'Status', ''].map(t => h('th', {}, t)))),
          h('tbody', {}, S.staff.map(p => h('tr', { class: p.active ? '' : 'muted' }, h('td', {}, p.full_name || '—', p.user_id === state.user?.id ? h('span', { class: 'pill' }, 'you') : null), h('td', {}, p.email), h('td', {}, ROLE_LABEL[p.role] || h('span', { class: 'error' }, 'no role')),
            h('td', {}, p.technician_id ? state.technicians.find(t => t.id === p.technician_id)?.name || '' : (p.role === 'technician' ? h('span', { class: 'flag' }, 'Not added in Setup yet') : '')), h('td', {}, p.last_sign_in_at ? fmtDateTime(p.last_sign_in_at) : '—'), h('td', {}, p.active ? h('span', { class: 'pill ok' }, 'Active') : h('span', { class: 'pill' }, 'Off')),
            h('td', { class: 'row gap' }, h('button', { class: 'btn small', type: 'button', disabled: !!S.error, onclick: () => staffDialog(p) }, 'Edit'), h('button', { class: 'btn small', type: 'button', disabled: !!S.error, onclick: () => passwordDialog(p) }, 'Password'), p.user_id === state.user?.id ? null : h('button', { class: 'btn small danger-ghost', type: 'button', disabled: !!S.error, onclick: () => removeLogin(p) }, 'Remove')))))))));
  }

  root.replaceChildren(h('h2', { class: 'view-title' }, 'Staff'), body);
  await load();
  return { refresh: load };
}
