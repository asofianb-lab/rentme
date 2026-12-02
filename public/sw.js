/* Guarda a "casca" da app para abrir depressa; os dados (/api) vão sempre à rede. */
const CACHE = 'aluguer-v77';
const SHELL = ['/entrar', '/style.css', '/app.js', '/work.js', '/finance.js', '/checks.js', '/loans.js', '/payroll.js', '/scan.js', '/sign.js', '/import.js', '/partners.js', '/icon.svg', '/logo.svg', '/icon-192.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/') || u.pathname.startsWith('/media/') || u.pathname.startsWith('/precos') || (u.pathname === '/' && !u.search)) return;
  e.respondWith(fetch(e.request).then(r => {
    const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('/entrar'))));
});
