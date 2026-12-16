import { CONFIG } from './config.js?v=202612161813';
const BUILD = '202612161813'; // bump on every release so browsers fetch fresh screens
import { h, toast, errMsg, debounce, openModal, confirmDialog } from './ui.js?v=202612161813';
import { icon } from './icons.js?v=202612161813';
import * as notify from './notify.js?v=202612161813';
import { startPhoneFilters } from './phonefilters.js?v=202612161813';
import { todayKey, weekdayOf } from './logic.js?v=202612161813';

if (CONFIG.ENV === 'test') {
  document.title = 'TEST · ' + document.title;
  const bar = document.createElement('div');
  bar.textContent = 'TEST SERVER · fake data only · not the real salon system';
  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#b3261e;color:#fff;font:700 12px/1 system-ui,sans-serif;text-align:center;padding:6px 8px;letter-spacing:.04em;pointer-events:none';
  document.body.append(bar); document.body.style.paddingTop = '24px';
}

const ROUTES = {
  dashboard: { label: 'Dashboard',   icon: 'dashboard', roles: ['reception', 'manager', 'technician', 'owner'], load: () => import('./views/dashboard.js?v=' + BUILD) },
  booking:   { group: 'Front desk', icon: 'booking', label: 'New booking', roles: ['reception', 'manager'],               load: () => import('./views/booking.js?v=' + BUILD) },
  calendar:  { group: 'Front desk', icon: 'calendar', label: 'Calendar',    roles: ['reception', 'manager', 'technician', 'owner'], load: () => import('./views/calendar.js?v=' + BUILD) },
  jobcards:  { group: 'Front desk', icon: 'jobcards', label: 'Job cards',   roles: ['reception', 'manager'],               load: () => import('./views/jobcards.js?v=' + BUILD) },
  myday:     { group: 'Front desk', icon: 'myday', label: 'My day',      roles: ['technician'],                          load: () => import('./views/myday.js?v=' + BUILD) },
  customers: { group: 'Front desk', icon: 'customers', label: 'Customers',   roles: ['reception', 'manager', 'owner'],      load: () => import('./views/customers.js?v=' + BUILD) },
  roster:    { group: 'Team', icon: 'roster', label: 'Roster',      roles: ['reception', 'manager'],               load: () => import('./views/roster.js?v=' + BUILD) },
  team:      { group: 'Team', label: 'Team & tips', icon: 'team',    roles: ['reception', 'manager', 'owner'],      load: () => import('./views/team.js?v=' + BUILD) },
  closing:   { group: 'Money', label: 'Close the day', icon: 'closing', roles: ['reception', 'manager', 'owner'],    load: () => import('./views/closing.js?v=' + BUILD) },
  invoices:  { group: 'Money', label: 'Invoices',    icon: 'invoices', roles: ['reception', 'manager', 'owner'],    load: () => import('./views/invoices.js?v=' + BUILD) },
  reports:   { group: 'Money', label: 'Reports',     icon: 'reports', roles: ['reception', 'manager', 'owner'],      load: () => import('./views/reports.js?v=' + BUILD) },
  setup:     { group: 'Admin', label: 'Setup',       icon: 'setup',   roles: ['manager'],                            load: () => import('./views/setup.js?v=' + BUILD) },
  staff:     { group: 'Admin', label: 'Staff',       icon: 'staff',   roles: ['manager'],                            load: () => import('./views/staff.js?v=' + BUILD) },
  audit:     { group: 'Admin', label: 'Audit log',   icon: 'audit',   roles: ['manager', 'owner'],                   load: () => import('./views/audit.js?v=' + BUILD) },
};

const loginEl = document.getElementById('login');
const appEl = document.getElementById('app');
let store, current = null, channel = null, routeSeq = 0;

function show(el) { loginEl.hidden = el !== loginEl; appEl.hidden = el !== appEl; }

// Sign-in layout: a dark brand panel (monogram, name, place) beside the form; on a phone the panel becomes a header band.
function loginShell(form) {
  const name = CONFIG.SALON_NAME, mono = name.split(/\s+/).filter(w => w.length > 1).map(w => w[0]).join('').slice(0, 2).toUpperCase() || name[0];
  const words = name.split(/\s+/), last = words.pop();
  return h('div', { class: 'login-split' },
    h('aside', { class: 'login-art' }, h('div', { class: 'login-mono' }, mono),
      h('div', { class: 'login-brand' }, h('h1', {}, words.join(' '), ' ', h('span', {}, last)), h('div', { class: 'login-rule' })),
      h('div', { class: 'login-place' }, 'Khalifa City · Abu Dhabi')),
    h('div', { class: 'login-side' }, form));
}

function notConfigured() {
  show(loginEl);
  loginEl.replaceChildren(loginShell(h('div', { class: 'login-card' },
    h('h2', {}, 'Almost there'),
    h('p', {}, 'Open ', h('code', {}, 'site/js/config.js'), ' and paste your Supabase project URL and anon key, then reload.'))));
}

function showLogin(message) {
  clearTimeout(idleTimer); idleTimer = null;
  show(loginEl);
  const email = h('input', { type: 'email', required: true, autocomplete: 'username', placeholder: 'you@salon.com' });
  const pass = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
  const err = h('p', { class: 'hint error' }, message || '');
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Sign in');
  loginEl.replaceChildren(loginShell(h('form', {
    class: 'login-card',
    onsubmit: async e => {
      e.preventDefault();
      btn.disabled = true; err.textContent = '';
      try { await store.signIn(email.value.trim(), pass.value); await boot(); }
      catch (ex) { err.textContent = ex.message === 'Invalid login credentials' ? 'Wrong email or password.' : errMsg(ex); btn.disabled = false; }
    },
  },
  h('h2', {}, 'Welcome back'), h('p', { class: 'muted login-sub' }, 'Sign in with your staff account'),
  h('label', { class: 'field' }, h('span', {}, 'Email'), email),
  h('label', { class: 'field' }, h('span', {}, 'Password'), pass),
  err, btn, h('p', { class: 'login-foot' }, 'Forgot your password? Ask the manager to reset it.'))));
  email.focus();
}

// Two-step sign-in for the manager and owner: enrol an authenticator app once, then enter the 6-digit code each sign-in.
async function mfaGate() {
  const st = await store.mfaState();
  if (!st.need) return;
  show(loginEl);
  let factorId = st.factorId, qr = null;
  const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '6-digit code' });
  const err = h('p', { class: 'hint error' }, '');
  const info = h('div', { class: 'stack' });
  if (st.need === 'enrol') {
    const e = await store.mfaEnrol(); factorId = e.factorId; qr = e;
    info.append(h('p', {}, 'Two-step sign-in is required. Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator or similar), then enter the code it shows.'),
      h('img', { src: e.qr, alt: 'QR code', style: 'width:180px;height:180px;align-self:center' }), h('p', { class: 'hint' }, `Cannot scan? Enter this key in the app: ${e.secret}`));
  } else info.append(h('p', {}, 'Enter the 6-digit code from your authenticator app.'));
  void qr;
  await new Promise(resolve => {
    const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Continue');
    loginEl.replaceChildren(loginShell(h('form', { class: 'login-card', onsubmit: async ev => {
      ev.preventDefault(); btn.disabled = true; err.textContent = '';
      try { await store.mfaVerify(factorId, code.value); resolve(); } catch (ex) { err.textContent = 'That code was not accepted. Try the newest code.'; btn.disabled = false; }
    } }, h('h2', {}, 'Two-step sign-in'), info, h('label', { class: 'field' }, h('span', {}, 'Code'), code), err, btn,
    h('button', { class: 'btn block', type: 'button', onclick: async () => { await store.signOut(); showLogin(); } }, 'Sign out'))));
    code.focus();
  });
}

// Sign out after a period without activity (minutes set in Setup, longer for reception and technicians)
let idleTimer = null, idleReset = null, idleBound = false;
function startIdle() {
  const s = store.state.settings || {}, role = store.state.profile.role;
  const mins = ['manager', 'owner'].includes(role) ? (s.idle_minutes_manager || 30) : (s.idle_minutes_staff || 60);
  idleReset = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(async () => { idleTimer = null; notify.unmountBell(); unsubscribe(); current?.destroy?.(); current = null; try { await store.signOut(); } catch { /* ignore */ } showLogin(`You were signed out after ${mins} minutes without activity.`); }, mins * 60000);
  };
  if (!idleBound) { ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'].forEach(ev => window.addEventListener(ev, () => { if (idleTimer) idleReset?.(); }, { passive: true })); idleBound = true; }
  idleReset();
}

async function boot() {
  try {
    const user = await store.getSessionUser();
    if (!user) return showLogin();
    await store.loadProfile();
    if (!store.state.profile) {
      await store.signOut();
      return showLogin('Your account has no role yet. Ask the manager to set it up.');
    }
    await store.loadReference();
    if (['manager', 'owner'].includes(store.state.profile.role) && store.state.settings?.require_mfa) await mfaGate();
    buildShell();
    startIdle();
    show(appEl);
    subscribe();
    await route();
  } catch (e) {
    console.error(e);
    showLogin(errMsg(e));
  }
}

function allowed() {
  const list = Object.entries(ROUTES).filter(([, r]) => r.roles.includes(store.state.profile.role));
  return store.state.profile.role === 'technician' ? list.sort(([a], [b]) => (b === 'myday') - (a === 'myday')) : list; // technicians land on My day
}

const SIDE_KEY = 'side-collapsed';
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

function buildShell() {
  const { profile } = store.state;
  const shell = h('div', { class: 'shell' + (lsGet(SIDE_KEY) === '1' ? ' collapsed' : '') });
  const closeDrawer = () => shell.classList.remove('open');
  const nav = h('nav', { class: 'nav', 'aria-label': 'Main' }, (() => {
    // menu grouped by when it is used; headings are skipped for technicians (only three items)
    const items = []; let last = null;
    for (const [key, r] of allowed()) {
      if (r.group && r.group !== last && profile.role !== 'technician') items.push(h('div', { class: 'nav-group' }, h('span', { class: 'lbl' }, r.group)));
      if (r.group) last = r.group;
      items.push(h('a', {
        href: `#/${key}`, 'data-route': key, title: r.label,
        onclick: e => { closeDrawer(); if (location.hash === `#/${key}`) { e.preventDefault(); route(); } },
      }, icon(r.icon || 'dashboard'), h('span', { class: 'lbl' }, r.label)));
    }
    return items;
  })());
  // logo and company name live at the top of the side menu (the collapse button is beside them); the top bar keeps only the bell and the user
  const name = store.salonName();
  const mkLogo = () => { const l = h('div', { class: 'logo' });
    if (store.logoUrl()) l.append(h('img', { src: store.logoUrl(), alt: `${name} logo` })); else l.append(h('span', { class: 'logo-ph', title: 'Logo placeholder' }, 'LOGO')); return l; };
  const logo = mkLogo();
  const toggle = h('button', { class: 'side-toggle', type: 'button', title: 'Collapse or expand the menu', 'aria-label': 'Collapse or expand the menu',
    onclick: () => { const c = shell.classList.toggle('collapsed'); lsSet(SIDE_KEY, c ? '1' : '0'); } }, icon('chevrons'));
  const sideHead = h('div', { class: 'side-head' }, mkLogo(), h('div', { class: 'brand lbl' }, name), toggle);
  const side = h('aside', { class: 'side' }, sideHead, nav);



  const display = profile.full_name || store.state.user.email;
  const initials = display.split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
  function passwordDialog() {
    const cur = h('input', { type: 'password', autocomplete: 'current-password' });
    const a = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'At least 8 characters' });
    const b = h('input', { type: 'password', autocomplete: 'new-password' });
    const f = (l, el) => h('label', { class: 'field' }, h('span', {}, l), el);
    openModal('Change my password', h('div', {}, f('Current password', cur), f('New password', a), f('Repeat the new password', b)),
      [{ label: 'Save password', class: 'primary', onClick: async close => {
        if (a.value.length < 8) { toast('The new password needs at least 8 characters', 'error'); return; }
        if (a.value !== b.value) { toast('The two new passwords do not match', 'error'); return; }
        try { await store.changeOwnPassword(cur.value, a.value); toast('Password changed', 'success'); close(); } catch (e) { toast(errMsg(e), 'error'); }
      } }]);
  }
  const menu = h('div', { class: 'usermenu', hidden: true },
    h('div', { class: 'um-id' }, h('strong', {}, display), h('span', {}, store.state.user.email || ''), h('span', { class: 'pill' }, profile.role)),
    profile.role === 'manager' ? h('button', { class: 'um-out', type: 'button', onclick: () => { menu.hidden = true; passwordDialog(); } }, icon('staff'), 'Change my password') : null,
    notify.pushMenuItem(),
    h('button', { class: 'um-out', type: 'button', onclick: async () => { notify.unmountBell(); unsubscribe(); current?.destroy?.(); current = null; await store.signOut(); showLogin(); } }, icon('signout'), 'Sign out'));
  const userBtn = h('button', { class: 'userbtn', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: e => { e.stopPropagation(); const open = menu.hidden; menu.hidden = !open; userBtn.setAttribute('aria-expanded', String(open)); } },
    h('span', { class: 'avatar' }, initials), h('span', { class: 'ub-text' }, h('strong', {}, display), h('small', {}, profile.role)), icon('chevron'));
  document.addEventListener('click', () => { menu.hidden = true; userBtn.setAttribute('aria-expanded', 'false'); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') menu.hidden = true; });
  const header = h('header', { class: 'app-header' },
    h('button', { class: 'menu-btn', type: 'button', 'aria-label': 'Open the menu', onclick: () => shell.classList.add('open') }, icon('menu')),
    h('div', { class: 'hdr-brand' }, logo, h('div', { class: 'brand' }, name)), h('div', { class: 'grow' }), notify.mountBell(), h('div', { class: 'user' }, userBtn, menu));

  appEl.replaceChildren(header, shell);
  shell.append(side, h('div', { class: 'backdrop', onclick: closeDrawer }),
    h('div', { class: 'content' }, h('div', { id: 'banner-root' }), h('main', { id: 'main', class: 'main' })));
  backupBanner();
  versionBanner();
}

// Managers see a red banner when the database is behind the website (a patch was missed)
async function versionBanner() {
  if (store.state.profile.role !== 'manager') return;
  const lvl = await store.dbPatchLevel();
  if (lvl >= store.REQUIRED_PATCH) return;
  const box = document.getElementById('banner-root');
  box.before(h('div', { class: 'banner banner-red' }, h('span', {}, `The database is at Patch ${lvl || 'unknown'} but this website needs Patch ${store.REQUIRED_PATCH}. Run the missing patch file in Supabase → SQL Editor before using it.`)));
}

// Remind the manager and owner when no backup was downloaded for 7 days, or on the backup day set in Setup
async function backupBanner() {
  const role = store.state.profile.role;
  if (!['manager', 'owner'].includes(role)) return;
  let last = null;
  try { last = role === 'manager' ? await store.lastBackup() : null; } catch { /* old database: fall back to the weekday reminder */ }
  const today = todayKey(), wd = weekdayOf(today), want = store.state.settings?.backup_weekday ?? 0;
  const ageDays = last ? (Date.now() - Date.parse(last)) / 86400000 : null;
  const overdue = role === 'manager' && (last === null ? true : ageDays >= 7);
  const backupDay = wd === want && lsGet('backup-done') !== today && (ageDays === null || ageDays >= 1);
  if (!overdue && !backupDay) return;
  const box = document.getElementById('banner-root');
  const btn = h('button', { class: 'btn small primary', type: 'button', onclick: async () => {
    btn.disabled = true;
    try {
      const data = await store.runBackup(() => confirmDialog(store.BACKUP_ASK, 'Yes, it saved'));
      if (!data) { toast(store.BACKUP_CANCELLED); btn.disabled = false; return; }
      lsSet('backup-done', today); box.replaceChildren();
      toast(store.backupMessage(data), data.skipped.length || data.excelFailed ? 'error' : 'success');
    } catch (e) { toast(errMsg(e), 'error'); btn.disabled = false; }
  } }, 'Download backup');
  box.replaceChildren(h('div', { class: 'banner' }, h('span', {}, last === null && overdue ? 'No backup has been downloaded yet. Download one and keep the file somewhere safe.' : overdue ? `The last backup was ${Math.floor(ageDays)} days ago. Download a new one and keep the file somewhere safe.` : 'It is backup day. Download this week’s backup and keep the file somewhere safe.'), btn,
    h('button', { class: 'btn small', type: 'button', onclick: () => box.replaceChildren() }, 'Later')));
}

async function route() {
  const my = ++routeSeq;
  const [name, arg] = location.hash.replace(/^#\/?/, '').split('/');
  const ok = allowed();
  // a technician opening a job-card link (from a notification) lands on that job's summary in My day
  if (name === 'jobcards' && arg && store.state.profile.role === 'technician') { history.replaceState(null, '', `#/myday/job-${arg}`); return route(); }
  const key = ROUTES[name] && ROUTES[name].roles.includes(store.state.profile.role) ? name : ok[0][0];
  if (key !== name) { history.replaceState(null, '', `#/${key}`); }
  appEl.querySelectorAll('[data-route]').forEach(a => a.classList.toggle('active', a.dataset.route === key));
  current?.destroy?.(); current = null;
  const main = document.getElementById('main');
  main.replaceChildren(h('p', { class: 'hint' }, 'Loading…'));
  try {
    const mod = await ROUTES[key].load();
    if (my !== routeSeq) return;
    const container = h('div', { class: 'view' });
    main.replaceChildren(container);
    const view = await mod.mount(container, { arg });
    if (my === routeSeq) current = view || null;
  } catch (e) {
    console.error(e);
    if (my === routeSeq) main.replaceChildren(h('p', { class: 'hint error' }, `Could not load this screen: ${errMsg(e)}`));
  }
}

// live updates: when someone else books or changes a job, refresh what's on screen
const ping = debounce(() => current?.refresh?.(), 700);
function subscribe() {
  unsubscribe();
  channel = store.sb.channel('live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'bookings' }, ping)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'booking_lines' }, ping)
    .subscribe();
}
function unsubscribe() { if (channel) { store.sb.removeChannel(channel); channel = null; } }

window.addEventListener('hashchange', () => { if (!appEl.hidden) route(); });
window.addEventListener('unhandledrejection', e => { console.error(e.reason); toast(errMsg(e.reason), 'error'); });

if (CONFIG.SUPABASE_URL.includes('YOUR-PROJECT') || CONFIG.SUPABASE_ANON_KEY.includes('YOUR-ANON')) notConfigured();
else if (!window.supabase) { show(loginEl); loginEl.replaceChildren(h('div', { class: 'login-card' }, h('p', { class: 'hint error' }, 'Could not load the Supabase library. Check your internet connection and reload.'))); }
else {
  store = await import('./store.js?v=' + BUILD);
  store.sb.auth.onAuthStateChange(evt => { if (evt === 'SIGNED_OUT' && appEl.hidden === false) showLogin(); });
  startPhoneFilters();
  await boot();
}
