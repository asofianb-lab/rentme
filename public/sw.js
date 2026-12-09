/* Guarda a "casca" da app para abrir depressa e, para o modo offline, os últimos dados de leitura (/api, só neste dispositivo; apagados ao entrar/sair). */
const CACHE = 'aluguer-v122', DATA = 'aluguer-data';
const SHELL = ['/entrar', '/style.css', '/app.js', '/work.js', '/finance.js', '/checks.js', '/loans.js', '/payroll.js', '/scan.js', '/sign.js', '/import.js', '/partners.js', '/extras.js', '/pos.js', '/polish.js', '/quick.js', '/agenda.js', '/windows.js', '/icon.svg', '/logo.svg', '/icon-192.png'];
const NO_DATA = /^\/api\/(super|export-all|users|apikey|webhooks|billing|login|logout|push|support|company\/logo|public|host-company|announcements)/;
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== DATA).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  if (u.pathname.startsWith('/api/')) {   // dados: rede primeiro; sem rede, a última cópia (marcada com X-Offline)
    if (NO_DATA.test(u.pathname)) return;
    e.respondWith(fetch(e.request).then(r => {
      if (r.ok && /json/.test(r.headers.get('content-type') || '')) { const copy = r.clone(); caches.open(DATA).then(c => c.put(e.request, copy)); }
      return r;
    }).catch(async () => {
      const hit = await caches.open(DATA).then(c => c.match(e.request));
      if (!hit) return new Response(JSON.stringify({ error: 'Sem ligação à internet.' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      const h = new Headers(hit.headers); h.set('X-Offline', '1');
      return new Response(await hit.blob(), { status: 200, headers: h });
    }));
    return;
  }
  if (u.pathname.startsWith('/media/') || u.pathname.startsWith('/precos') || (u.pathname === '/' && !u.search)) return;
  e.respondWith(fetch(e.request).then(r => {
    const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('/entrar'))));
});
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch { }
  e.waitUntil(self.registration.showNotification(d.title || 'Rentcase', { body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/entrar' }, tag: d.tag || undefined }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || '/entrar';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => { const c = cs.find(x => 'focus' in x); return c ? c.focus() : self.clients.openWindow(url); }));
});
