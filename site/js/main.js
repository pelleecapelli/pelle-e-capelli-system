import { CONFIG } from './config.js?v=202612111851';
const BUILD = '202612111851'; // bump on every release so browsers fetch fresh screens
import { h, toast, errMsg, debounce } from './ui.js?v=202612111851';
import { icon } from './icons.js?v=202612111851';
import { todayKey, weekdayOf } from './logic.js?v=202612111851';

const ROUTES = {
  dashboard: { label: 'Dashboard',   icon: 'dashboard', roles: ['reception', 'manager', 'technician', 'owner'], load: () => import('./views/dashboard.js?v=' + BUILD) },
  booking:   { icon: 'booking', label: 'New booking', roles: ['reception', 'manager'],               load: () => import('./views/booking.js?v=' + BUILD) },
  calendar:  { icon: 'calendar', label: 'Calendar',    roles: ['reception', 'manager', 'technician', 'owner'], load: () => import('./views/calendar.js?v=' + BUILD) },
  jobcards:  { icon: 'jobcards', label: 'Job cards',   roles: ['reception', 'manager'],               load: () => import('./views/jobcards.js?v=' + BUILD) },
  myday:     { icon: 'myday', label: 'My day',      roles: ['technician'],                          load: () => import('./views/myday.js?v=' + BUILD) },
  team:      { label: 'Team & tips', icon: 'team',    roles: ['reception', 'manager', 'owner'],      load: () => import('./views/team.js?v=' + BUILD) },
  closing:   { label: 'Close the day', icon: 'closing', roles: ['reception', 'manager', 'owner'],    load: () => import('./views/closing.js?v=' + BUILD) },
  customers: { icon: 'customers', label: 'Customers',   roles: ['reception', 'manager', 'owner'],      load: () => import('./views/customers.js?v=' + BUILD) },
};

const loginEl = document.getElementById('login');
const appEl = document.getElementById('app');
let store, current = null, channel = null, routeSeq = 0;

function show(el) { loginEl.hidden = el !== loginEl; appEl.hidden = el !== appEl; }

function notConfigured() {
  show(loginEl);
  loginEl.replaceChildren(h('div', { class: 'login-card' },
    h('h1', {}, 'Almost there'),
    h('p', {}, 'Open ', h('code', {}, 'site/js/config.js'), ' and paste your Supabase project URL and anon key, then reload.')));
}

function showLogin(message) {
  show(loginEl);
  const email = h('input', { type: 'email', required: true, autocomplete: 'username', placeholder: 'you@salon.com' });
  const pass = h('input', { type: 'password', required: true, autocomplete: 'current-password' });
  const err = h('p', { class: 'hint error' }, message || '');
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Sign in');
  loginEl.replaceChildren(h('form', {
    class: 'login-card',
    onsubmit: async e => {
      e.preventDefault();
      btn.disabled = true; err.textContent = '';
      try { await store.signIn(email.value.trim(), pass.value); await boot(); }
      catch (ex) { err.textContent = ex.message === 'Invalid login credentials' ? 'Wrong email or password.' : errMsg(ex); btn.disabled = false; }
    },
  },
  h('h1', {}, CONFIG.SALON_NAME), h('p', { class: 'muted' }, 'Staff sign in'),
  h('label', { class: 'field' }, h('span', {}, 'Email'), email),
  h('label', { class: 'field' }, h('span', {}, 'Password'), pass),
  err, btn));
  email.focus();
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
    buildShell();
    show(appEl);
    subscribe();
    await route();
  } catch (e) {
    console.error(e);
    showLogin(errMsg(e));
  }
}

function allowed() { return Object.entries(ROUTES).filter(([, r]) => r.roles.includes(store.state.profile.role)); }

const SIDE_KEY = 'side-collapsed';
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

function buildShell() {
  const { profile } = store.state;
  const shell = h('div', { class: 'shell' + (lsGet(SIDE_KEY) === '1' ? ' collapsed' : '') });
  const closeDrawer = () => shell.classList.remove('open');
  // clicking the item you're already on reloads it (e.g. leave the "booking confirmed" screen for a fresh form)
  const nav = h('nav', { class: 'nav', 'aria-label': 'Main' }, allowed().map(([key, r]) => h('a', {
    href: `#/${key}`, 'data-route': key, title: r.label,
    onclick: e => { closeDrawer(); if (location.hash === `#/${key}`) { e.preventDefault(); route(); } },
  }, icon(r.icon || 'dashboard'), h('span', { class: 'lbl' }, r.label))));
  const toggle = h('button', { class: 'side-toggle', type: 'button', title: 'Collapse or expand the menu', 'aria-label': 'Collapse or expand the menu',
    onclick: () => { const c = shell.classList.toggle('collapsed'); lsSet(SIDE_KEY, c ? '1' : '0'); } }, icon('chevrons'));
  const out = h('button', { class: 'side-out', type: 'button', title: 'Sign out', onclick: async () => { unsubscribe(); current?.destroy?.(); current = null; await store.signOut(); showLogin(); } }, icon('signout'), h('span', { class: 'lbl' }, 'Sign out'));
  const side = h('aside', { class: 'side' },
    h('div', { class: 'side-head' }, h('div', { class: 'brand' }, h('span', { class: 'lbl' }, store.salonName()), h('span', { class: 'mono' }, store.salonName().split(/\s+/).map(w => w[0]).join('').slice(0, 2))), toggle),
    nav,
    h('div', { class: 'side-foot' }, h('div', { class: 'who' }, h('strong', { class: 'lbl' }, profile.full_name || store.state.user.email), h('span', { class: 'lbl' }, profile.role)), out));
  const bar = h('div', { class: 'mobilebar' },
    h('button', { class: 'menu-btn', type: 'button', 'aria-label': 'Open the menu', onclick: () => shell.classList.add('open') }, icon('menu')),
    h('div', { class: 'brand' }, store.salonName()));
  appEl.replaceChildren(shell);
  shell.append(side, h('div', { class: 'backdrop', onclick: closeDrawer }),
    h('div', { class: 'content' }, bar, h('div', { id: 'banner-root' }), h('main', { id: 'main', class: 'main' })));
  backupBanner();
}

// Sunday (or the day set in Setup): remind the manager and owner to download a backup
function backupBanner() {
  const role = store.state.profile.role;
  if (!['manager', 'owner'].includes(role)) return;
  const today = todayKey(), wd = weekdayOf(today), want = store.state.settings?.backup_weekday ?? 0;
  if (wd !== want || lsGet('backup-done') === today) return;
  const box = document.getElementById('banner-root');
  const btn = h('button', { class: 'btn small primary', type: 'button', onclick: async () => {
    btn.disabled = true;
    try {
      const data = await store.exportBackup();
      const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
      const a = h('a', { href: URL.createObjectURL(blob), download: `pelle-e-capelli-backup-${today}.json` }); document.body.append(a); a.click(); a.remove();
      lsSet('backup-done', today); box.replaceChildren();
      toast(data.skipped.length ? `Backup saved (some tables were not readable: ${data.skipped.join(', ')})` : 'Backup saved. Keep the file somewhere safe.', 'success');
    } catch (e) { toast(errMsg(e), 'error'); btn.disabled = false; }
  } }, 'Download backup');
  box.replaceChildren(h('div', { class: 'banner' }, h('span', {}, 'It is backup day. Download this week’s backup and keep the file somewhere safe.'), btn,
    h('button', { class: 'btn small', type: 'button', onclick: () => box.replaceChildren() }, 'Later')));
}

async function route() {
  const my = ++routeSeq;
  const [name, arg] = location.hash.replace(/^#\/?/, '').split('/');
  const ok = allowed();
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
  await boot();
}
