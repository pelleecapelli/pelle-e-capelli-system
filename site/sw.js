// Service worker: shows phone notifications and opens the right page when one is tapped.
// It does not cache anything, so the site always loads the newest version.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Pelle E Capelli', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Pelle E Capelli', {
    body: d.body || '', tag: d.tag || undefined, data: { url: d.url || '' },
    icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '';
  const base = self.registration.scope;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (c.url.startsWith(base)) { c.postMessage({ type: 'open', url }); return c.focus(); }
    return self.clients.openWindow(base + url);
  }));
});
