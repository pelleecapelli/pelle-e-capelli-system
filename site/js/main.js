import { CONFIG } from './config.js?v=202612111824';
const BUILD = '202612111824'; // bump on every release so browsers fetch fresh screens
import { h, toast, errMsg, debounce } from './ui.js?v=202612111824';

const ROUTES = {
  dashboard: { label: 'Dashboard',   roles: ['reception', 'manager', 'technician', 'owner'], load: () => import('./views/dashboard.js?v=' + BUILD) },
  booking:   { label: 'New booking', roles: ['reception', 'manager'],               load: () => import('./views/booking.js?v=' + BUILD) },
  calendar:  { label: 'Calendar',    roles: ['reception', 'manager', 'technician', 'owner'], load: () => import('./views/calendar.js?v=' + BUILD) },
  jobcards:  { label: 'Job cards',   roles: ['reception', 'manager'],               load: () => import('./views/jobcards.js?v=' + BUILD) },
  myday:     { label: 'My day',      roles: ['technician'],                          load: () => import('./views/myday.js?v=' + BUILD) },
  customers: { label: 'Customers',   roles: ['reception', 'manager', 'owner'],      load: () => import('./views/customers.js?v=' + BUILD) },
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

function buildShell() {
  const { profile } = store.state;
  // clicking the tab you're already on reloads it (e.g. leave the "booking confirmed" screen for a fresh form)
  const nav = h('nav', { class: 'nav', 'aria-label': 'Main' }, allowed().map(([key, r]) => h('a', {
    href: `#/${key}`, 'data-route': key,
    onclick: e => { if (location.hash === `#/${key}`) { e.preventDefault(); route(); } },
  }, r.label)));
  appEl.replaceChildren(
    h('header', { class: 'topbar' },
      h('div', { class: 'brand' }, store.salonName()),
      nav,
      h('div', { class: 'who' },
        h('span', {}, `${profile.full_name || store.state.user.email} · ${profile.role}`),
        h('button', { class: 'btn small', onclick: async () => { unsubscribe(); current?.destroy?.(); current = null; await store.signOut(); showLogin(); } }, 'Sign out'))),
    h('main', { id: 'main', class: 'main' }));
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
