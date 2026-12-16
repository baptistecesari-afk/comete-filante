// Comète Filante sans réseau : ce petit programme garde une copie du jeu sur l'appareil.
// - Le jeu (index.html) : on prend toujours la version en ligne si le réseau répond, sinon la copie gardée.
// - Le classement et le jeu en ligne (/api/) ne sont jamais gardés : ils ont besoin du réseau.
const CACHE = 'comete-v1';
const FILES = ['/', '/manifest.webmanifest', '/icone-192.png', '/icone-512.png', '/icone-apple.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// le réseau a 4 secondes pour répondre ; s'il est trop lent, on joue avec la copie
const fromNetwork = req => new Promise((ok, ko) => {
  const t = setTimeout(() => ko(new Error('lent')), 4000);
  fetch(req).then(r => { clearTimeout(t); ok(r); }, err => { clearTimeout(t); ko(err); });
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const isPage = req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html';
  if (isPage) {
    e.respondWith(fromNetwork(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put('/', copy)); }
      return res;
    }).catch(() => caches.match('/').then(r => r || fetch(req))));
    return;
  }
  e.respondWith(caches.match(req, { ignoreSearch: true }).then(r => r || fetch(req).then(res => {
    if (res.ok && FILES.includes(url.pathname)) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  })));
});
