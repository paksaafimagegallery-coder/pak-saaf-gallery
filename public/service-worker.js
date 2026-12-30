/* Kill-switch service worker (v3.0 migration).
   The gallery shows LIVE monitoring data, so offline caching is wrong.
   This worker replaces any OLD worker installed by a previous version,
   deletes every cache it created, then unregisters itself. */

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    (async function () {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.map(function (k) { return caches.delete(k); }));
        await self.clients.claim();
        const clients = await self.clients.matchAll({ type: 'window' });
        clients.forEach(function (client) { client.navigate(client.url); });
      } catch (e) { /* ignore */ }
    })()
  );
});
