/* Gossip · service worker
   Guarda la app en el teléfono para que abra aunque el centro no tenga señal.
   Las fotos y los registros viajan a Google Sheets por la cola de la app. */

const CACHE = 'gossip-v5';
const SHELL = [
  './',
  'index.html',
  'styles.css?v=3',
  'app.js?v=4',
  'jspdf.umd.min.js',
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

  // Solo la propia app: nunca tocar la API (Apps Script / Drive) ni nada externo.
  if (url.origin !== location.origin) return;

  // Navegación (index.html): primero red para recibir la versión nueva, luego caché sin señal
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req).then((c) => c || caches.match('index.html')))
    );
    return;
  }

  // Resto de la app: primero caché, luego red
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
