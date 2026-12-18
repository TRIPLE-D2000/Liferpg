// Life RPG service worker. It does NOT cache anything (so your uploaded updates always load immediately).
// Its only jobs: let the app show system notifications (Android needs this) and focus the app when one is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) if ('focus' in c) return c.focus();
    return self.clients.openWindow((event.notification.data && event.notification.data.url) || './');
  })());
});
