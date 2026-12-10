/* Gossip · service worker
   Guarda la app en el teléfono para que abra aunque el centro no tenga señal.
   Las fotos y los registros viajan a Google Sheets por la cola de la app. */

const CACHE = 'gossip-v1';
const SHELL = [
  './',
  'index.html',
  'styles.css?v=1',
  'app.js?v=1',
  'manifest.json',
  'logo-pink.png',
  'logo-magenta.png',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Nunca cachear la API de Google ni las fotos de Drive
  if (url.hostname.indexOf('script.google.com') > -1 || url.hostname.indexOf('googleusercontent') > -1) {
    return;
  }

  // App shell: primero caché, luego red
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res && res.status === 200 && url.origin === location.origin) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached || caches.match('index.html'));
      return cached || network;
    })
  );
});
