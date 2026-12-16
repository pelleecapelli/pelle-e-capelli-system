// Notifications: the bell in the header, the list, the sound, and the phone push opt-in.
import { CONFIG } from './config.js?v=202612161645';
import * as store from './store.js?v=202612161645';
import { h, toast } from './ui.js?v=202612161645';
import { icon } from './icons.js?v=202612161645';

const ls = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } } };
const soundOn = () => ls.get('pc_notify_sound') !== 'off';
const TAG_ICON = { approve: '✋', signoff: '✍️', extra: '➕', price: '💲', ready: '✅', note: '📝', reminder: '⏰', assign: '🔀' };

let items = [], timer = null, chan = null, tickTimer = null, baseTitle = document.title, audio = null, firstLoad = true;

function beep() {
  if (!soundOn()) return;
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    const t = audio.currentTime;
    [[880, 0], [1175, 0.14]].forEach(([f, d]) => {
      const o = audio.createOscillator(), g = audio.createGain();
      o.type = 'sine'; o.frequency.value = f; g.gain.setValueAtTime(0.0001, t + d); g.gain.exponentialRampToValueAtTime(0.18, t + d + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.22);
      o.connect(g).connect(audio.destination); o.start(t + d); o.stop(t + d + 0.25);
    });
  } catch { /* the browser may block sound until the first tap */ }
}

function ago(iso) {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (m < 1) return 'now'; if (m < 60) return m + ' min'; const hr = Math.round(m / 60); if (hr < 24) return hr + ' h';
  return Math.round(hr / 24) + ' d';
}

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && !!CONFIG.VAPID_PUBLIC_KEY;
const b64 = s => { const p = '='.repeat((4 - s.length % 4) % 4), r = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(r, c => c.charCodeAt(0)); };
const ab64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;

async function registration() { return navigator.serviceWorker.register('sw.js', { scope: './' }).then(() => navigator.serviceWorker.ready); }

export async function pushState() {
  if (!pushSupported()) return isIos() && !isStandalone() ? 'ios-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  try { const reg = await navigator.serviceWorker.getRegistration(); const sub = reg && await reg.pushManager.getSubscription(); return sub && Notification.permission === 'granted' ? 'on' : 'off'; } catch { return 'off'; }
}

export async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notifications were not allowed on this device. Allow them in the browser settings and try again.');
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  // a registration made with an older key can never be delivered to: replace it
  if (sub && sub.options?.applicationServerKey && ab64(sub.options.applicationServerKey) !== CONFIG.VAPID_PUBLIC_KEY) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(CONFIG.VAPID_PUBLIC_KEY) });
  const j = sub.toJSON();
  const label = (navigator.userAgentData?.platform || navigator.platform || 'Device') + ' · ' + (/mobile/i.test(navigator.userAgent) ? 'phone' : 'computer');
  await store.pushSubscribe(sub.endpoint, j.keys.p256dh, j.keys.auth, label);
}
export async function disablePush() {
  const reg = await navigator.serviceWorker.getRegistration(); const sub = reg && await reg.pushManager.getSubscription();
  if (sub) { try { await store.pushUnsubscribe(sub.endpoint); } catch { /* ignore */ } await sub.unsubscribe(); }
}

export async function healPush() {
  try {
    if (!pushSupported() || Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker.getRegistration(); const sub = reg && await reg.pushManager.getSubscription();
    if (sub) await enablePush();
  } catch { /* ignore */ }
}

export function mountBell() {
  const badge = h('span', { class: 'bell-badge', hidden: true });
  const list = h('div', { class: 'np-list' });
  const soundBox = h('input', { type: 'checkbox', onchange: e => ls.set('pc_notify_sound', e.target.checked ? 'on' : 'off') }); soundBox.checked = soundOn();
  const panel = h('div', { class: 'notif-panel', hidden: true },
    h('div', { class: 'np-head' }, h('strong', {}, 'Notifications'),
      h('button', { type: 'button', class: 'np-link', onclick: async () => { await store.markNotificationsRead(null); items.forEach(i => { i.read_at = i.read_at || new Date().toISOString(); }); paint(); } }, 'Mark all as read')),
    list,
    h('label', { class: 'np-foot' }, soundBox, h('span', {}, 'Sound on')));
  const btn = h('button', { class: 'bell-btn', type: 'button', 'aria-label': 'Notifications', 'aria-haspopup': 'true',
    onclick: e => { e.stopPropagation(); panel.hidden = !panel.hidden; if (!panel.hidden) { load(); beep.primed = true; } } }, icon('bell'), badge);
  const wrap = h('div', { class: 'bell' }, btn, panel);
  panel.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', () => { panel.hidden = true; });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') panel.hidden = true; });

  function paint() {
    const unread = items.filter(i => !i.read_at).length;
    badge.textContent = unread > 99 ? '99+' : String(unread); badge.hidden = unread === 0;
    document.title = unread ? `(${unread}) ${baseTitle}` : baseTitle;
    list.replaceChildren(...(items.length ? items.map(i => h('button', { type: 'button', class: 'np-item' + (i.read_at ? '' : ' unread'),
      onclick: async () => { panel.hidden = true; if (!i.read_at) { i.read_at = new Date().toISOString(); paint(); store.markNotificationsRead([i.id]).catch(() => {}); } if (i.link) location.hash = i.link; } },
      h('span', { class: 'np-ico' }, TAG_ICON[i.tag] || '🔔'),
      h('span', { class: 'np-txt' }, h('strong', {}, i.title), i.body ? h('small', {}, i.body) : null),
      h('span', { class: 'np-time' }, ago(i.created_at)))) : [h('div', { class: 'np-empty' }, 'Nothing new. You are all caught up.')]));
  }
  async function load() {
    try {
      const fresh = await store.fetchNotifications();
      const known = new Set(items.map(i => i.id));
      const added = fresh.filter(i => !known.has(i.id) && !i.read_at);
      items = fresh; paint();
      if (!firstLoad && added.length) { beep(); toast(added.length === 1 ? added[0].title : `${added.length} new notifications`, 'info'); }
      firstLoad = false;
    } catch { /* offline or patch not yet run */ }
  }
  load(); healPush(); timer = setInterval(load, 30000);
  window.addEventListener('focus', load);
  try { chan = store.sb.channel('notif').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications' }, load).subscribe(); } catch { /* polling still works */ }
  // the day reminder is also raised by the database every 10 minutes when it can; this covers the case where it cannot
  const tick = () => store.notificationsTick().then(load).catch(() => {});
  tick(); tickTimer = setInterval(tick, 5 * 60000);
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => { if (e.data?.type === 'open' && e.data.url) location.hash = e.data.url; });
  return wrap;
}

export function unmountBell() {
  clearInterval(timer); clearInterval(tickTimer); timer = tickTimer = null; items = []; firstLoad = true; document.title = baseTitle;
  if (chan) { try { store.sb.removeChannel(chan); } catch { /* ignore */ } chan = null; }
}

// The block inside the user menu: turn phone notifications on or off for this device
export function pushMenuItem() {
  const label = h('span', {}, 'Phone notifications'), sub = h('small', { class: 'um-sub' });
  const btn = h('button', { class: 'um-out', type: 'button' }, icon('bell'), label);
  const row = h('div', { class: 'um-push' }, btn, sub);
  async function refresh() {
    const st = await pushState();
    btn.disabled = false;
    const m = { on: ['Turn off phone notifications', 'On for this device'], off: ['Turn on phone notifications', 'Get alerts even when the app is closed'],
      blocked: ['Notifications are blocked', 'Allow them for this site in the browser settings'], unsupported: ['Phone notifications unavailable', 'This browser does not support them'],
      'ios-install': ['Add to Home Screen first', 'On iPhone: Share → Add to Home Screen, then open the app from there (iOS 16.4 or newer)'] }[st];
    label.textContent = m[0]; sub.textContent = m[1]; btn.dataset.state = st;
    btn.disabled = !['on', 'off'].includes(st);
  }
  btn.addEventListener('click', async e => {
    e.stopPropagation(); btn.disabled = true;
    try { if (btn.dataset.state === 'on') { await disablePush(); toast('Phone notifications turned off on this device', 'success'); } else { await enablePush(); toast('Phone notifications are on for this device', 'success'); } }
    catch (err) { toast(err.message || 'Could not change phone notifications', 'error'); }
    refresh();
  });
  refresh();
  return row;
}
