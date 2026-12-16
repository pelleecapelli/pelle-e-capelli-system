import { state, fetchStaff, staffAdmin, staffOpenWork, reassignUpcoming, auditStaff } from '../store.js?v=202612161737';
import { h, toast, errMsg, openModal, setKids, confirmDialog } from '../ui.js?v=202612161737';
import { WEEKDAYS, fmtDateTime } from '../logic.js?v=202612161737';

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

  // Switching a login off: show open work first, reassign upcoming services, ask why. Resolves with the reason, or null if cancelled.
  async function deactivateFlow(p) {
    const w = p.technician_id ? await staffOpenWork(p.user_id) : { lines: 0, tips_owed: 0, payouts_unsigned: 0 };
    return new Promise(resolve => {
      let done = false; const fin = v => { done = true; resolve(v); };
      const others = state.technicians.filter(t => t.active && t.id !== p.technician_id);
      const sel = h('select', {}, others.map(t => h('option', { value: t.id }, t.name)));
      const reason = h('input', { type: 'text', placeholder: 'Reason (required)' });
      const notes = [];
      if (w.lines > 0) notes.push(h('li', {}, `${w.lines} upcoming service(s) need a new technician.`));
      if (Number(w.tips_owed) > 0) notes.push(h('li', {}, `Tips owed: AED ${Number(w.tips_owed).toFixed(2)}. They stay visible for payout.`));
      if (w.payouts_unsigned > 0) notes.push(h('li', {}, `${w.payouts_unsigned} tip payout(s) are waiting for sign-off.`));
      openModal(`Switch off ${p.full_name || p.email}?`, h('div', { class: 'stack' },
        notes.length ? h('ul', {}, notes) : h('p', {}, 'No open work.'),
        w.lines > 0 ? field('Reassign all upcoming services to', sel) : null, field('Reason', reason),
        h('p', { class: 'hint' }, 'History, commission and reports are kept. The person can no longer sign in. This is recorded in the audit log.')),
      [{ label: 'Cancel', onClick: c => { fin(null); c(); } }, { label: w.lines > 0 ? 'Reassign and switch off' : 'Switch off', class: 'danger', onClick: async c => {
        if (!reason.value.trim()) { toast('Give a reason', 'error'); return; }
        if (w.lines > 0) { if (!sel.value) { toast('No other technician is available', 'error'); return; } await reassignUpcoming(p.technician_id, sel.value, `Account switched off: ${reason.value.trim()}`); }
        fin(reason.value.trim()); c();
      } }], { onClose: () => { if (!done) resolve(null); } });
    });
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
          if (isNew) { const r = await staffAdmin('create', { ...base, email: f.email.value.trim(), password: pwb.pw.value }); try { if (r?.user_id) await auditStaff(r.user_id, 'created login', { role: base.role }); } catch { /* log only */ } toast('Login created — pass the password to them in person', 'success'); }
          else {
            let why = null;
            if (p.active !== false && !f.active.checked) { why = await deactivateFlow(p); if (why === null) return; }
            await staffAdmin('update', { ...base, user_id: p.user_id, active: f.active.checked });
            try { if (why) await auditStaff(p.user_id, 'switched off login', { reason: why }); else await auditStaff(p.user_id, p.active === false && f.active.checked ? 'switched on login' : 'changed login', { role: base.role }); } catch { /* log only */ }
            toast('Saved', 'success');
          }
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

  // a login nobody uses is a risk (a leaver's account stays open): flag active logins unused for 30+ days
  const STALE_DAYS = 30;
  const daysUnused = p => (p.last_sign_in_at ? Math.floor((Date.now() - Date.parse(p.last_sign_in_at)) / 86400000) : null);
  const isStale = p => !S.error && p.active !== false && (p.last_sign_in_at ? daysUnused(p) >= STALE_DAYS : true);
  const staleTag = p => (isStale(p) ? h('span', { class: 'warn-pill', style: 'margin-left:.4rem' }, p.last_sign_in_at ? `${daysUnused(p)} days` : 'Never signed in') : null);

  function draw() {
    const stale = S.staff.filter(isStale);
    setKids(body,
      stale.length ? h('div', { class: 'warn-box' }, `${stale.length} login${stale.length > 1 ? 's have' : ' has'} not been used for ${STALE_DAYS}+ days (or never signed in): ${stale.map(p => p.full_name || p.email).join(', ')}. If the person has left, switch their login off today.`) : null,
      S.error ? h('div', { class: 'banner' }, h('span', {}, `Account management is not switched on yet (${S.error}). Follow “Staff accounts” in the go-live guide to deploy it. Roles shown below come from the database.`)) : null,
      h('section', { class: 'card' }, h('div', { class: 'row gap spread' }, h('h3', {}, 'Staff logins'), h('button', { class: 'btn small primary', type: 'button', disabled: !!S.error, onclick: () => staffDialog() }, '+ New login')),
        h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl plain' }, h('thead', {}, h('tr', {}, ['Name', 'Email', 'Role', 'Technician', 'Last sign-in', 'Status', ''].map(t => h('th', {}, t)))),
          h('tbody', {}, S.staff.map(p => h('tr', { class: p.active ? '' : 'muted' }, h('td', {}, p.full_name || '—', p.user_id === state.user?.id ? h('span', { class: 'pill' }, 'you') : null), h('td', {}, p.email), h('td', {}, ROLE_LABEL[p.role] || h('span', { class: 'error' }, 'no role')),
            h('td', {}, p.technician_id ? state.technicians.find(t => t.id === p.technician_id)?.name || '' : (p.role === 'technician' ? h('span', { class: 'flag' }, 'Not added in Setup yet') : '')), h('td', {}, p.last_sign_in_at ? fmtDateTime(p.last_sign_in_at) : '—', staleTag(p)), h('td', {}, p.active ? h('span', { class: 'pill ok' }, 'Active') : h('span', { class: 'pill' }, 'Off')),
            h('td', { class: 'row gap' }, h('button', { class: 'btn small', type: 'button', disabled: !!S.error, onclick: () => staffDialog(p) }, 'Edit'), h('button', { class: 'btn small', type: 'button', disabled: !!S.error, onclick: () => passwordDialog(p) }, 'Password'), p.user_id === state.user?.id ? null : h('button', { class: 'btn small danger-ghost', type: 'button', disabled: !!S.error, onclick: () => removeLogin(p) }, 'Remove')))))))));
  }

  root.replaceChildren(h('h2', { class: 'view-title' }, 'Staff'), body);
  await load();
  return { refresh: load };
}
