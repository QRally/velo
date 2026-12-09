// Change VERSION whenever you edit any app file, so phones pick up the update.
const VERSION = 'velo-v6';
const TILES = 'velo-tiles';
const SHELL = ['./', 'index.html', 'styles.css', 'core.js', 'map.js', 'app.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' }))))));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('velo-v') && k !== VERSION).map(k => caches.delete(k)))).then(() => clients.claim())
));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.hostname.endsWith('.tile.opentopomap.org')) {
    // Keep tiles you have actually viewed (no bulk downloading), newest 800.
    const key = 'https://tile.opentopomap.org' + url.pathname;
    e.respondWith(caches.open(TILES).then(async cache => {
      const hit = await cache.match(key);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) {
        e.waitUntil(cache.put(key, res.clone()).then(() => cache.keys())
          .then(keys => Promise.all(keys.slice(0, Math.max(0, keys.length - 800)).map(k => cache.delete(k)))));
      }
      return res;
    }));
  } else if (url.origin === location.origin) {
    e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request)));
  }
});
