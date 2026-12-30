// Offline support. The app is served from the cache straight away and refreshed in the
// background, so a weak signal never holds it up. Bump VERSION when files are added or removed.
const VERSION = 'nano-daw-2';
const FILES = [
  './',
  'index.html',
  'styles.css',
  'manifest.json',
  'js/main.js',
  'js/store.js',
  'js/db.js',
  'js/engine.js',
  'js/synth.js',
  'js/recorder.js',
  'js/rec-worklet.js',
  'js/editor.js',
  'js/notes.js',
  'js/exporter.js',
  'js/ui.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const key = url.origin + url.pathname; // ignore query strings
    const hit = await cache.match(key);
    const fresh = fetch(e.request)
      .then(res => {
        if (res.ok) cache.put(key, res.clone());
        return res;
      })
      .catch(() => hit || Response.error());
    if (hit) e.waitUntil(fresh);
    return hit || fresh;
  })());
});
