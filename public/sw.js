// Sakura · 樱璃小筑 service worker: cache the static shell for installable PWA +
// fast repeat opens. API traffic is NEVER cached (authed, live data) —
// network only. Navigations network-first so deploys show up immediately,
// falling back to the cached shell offline.
const BUILD = '__BUILD__';
const CACHE = 'sakura-shell-v6-' + BUILD;
const SHELL = [
  '/', '/index.html',
  '/style.css?v=' + BUILD, '/app.js?v=' + BUILD, '/markdown.js?v=' + BUILD,
  '/cache.js?v=' + BUILD, '/mention.js?v=' + BUILD, '/dockind.js?v=' + BUILD, '/picker.js?v=' + BUILD, '/sakura.js?v=' + BUILD,
  '/favicon.svg?v=' + BUILD, '/manifest.webmanifest?v=' + BUILD,
  '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png',
  '/apple-touch-icon.png?v=' + BUILD,
  '/avatars/group.jpg', '/avatars/takagi.jpg', '/avatars/moli.jpg', '/avatars/xiaolin.jpg', '/avatars/lingshuang.jpg', '/avatars/mingyue.jpg',
];

const CORE = SHELL.filter(u => !u.startsWith('/avatars/'));
const OPTIONAL = SHELL.filter(u => u.startsWith('/avatars/'));
self.addEventListener('install', e => {
  // Core shell must precache completely before this worker may take
  // over (and activation deletes the old cache): a partial shell must
  // never replace a working one. Avatars are optional decoration.
  e.waitUntil(caches.open(CACHE).then(async c => {
    await Promise.all(CORE.map(u => c.add(u)));
    await Promise.allSettled(OPTIONAL.map(u => c.add(u)));
    await self.skipWaiting();
  }));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
    .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
    .then(clients => clients.forEach(c =>
      c.postMessage({ type: 'sakura-sw-activated', build: BUILD }))));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (e.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/')) return; // network only, never cache
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request.url, { cache: 'no-store', credentials: 'same-origin' })
      .then(res => {
        // Only a successful navigation may replace the cached shell;
        // a 401/5xx error page must not become the offline app.
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put('/index.html', copy));
        }
        return res;
      })
      .catch(() => caches.match('/index.html')));
    return;
  }
  // Versioned assets (?v=BUILD) are immutable: cache-first is safe.
  // Anything unversioned is network-first so a deploy can never be
  // masked by a stale shell (the old stale-while-revalidate bug).
  const versioned = url.searchParams.get('v') === BUILD;
  e.respondWith(caches.match(e.request).then(async cached => {
    if (versioned && cached) return cached;
    try {
      const res = await fetch(e.request, versioned ? undefined : { cache: 'no-cache' });
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return res;
    } catch {
      if (cached) return cached;
      throw new Error('offline and not cached: ' + url.pathname);
    }
  }));
});

// ---- Web Push: Sakura自己的 App 通知 ----
self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data && e.data.text() }; }
  const title = data.title || 'Sakura';
  const options = {
    body: data.body || '姐妹发来一条新消息',
    icon: data.icon || '/icon-192.png',
    badge: data.badge || '/icon-192.png',
    tag: data.tag || 'sakura',
    data: { url: data.url || '/' },
  };
  e.waitUntil((async () => {
    await self.registration.showNotification(title, options);
    // App badge where supported (installed PWA on iOS 16.4+/desktop).
    try {
      if (navigator.setAppBadge) {
        const notes = await self.registration.getNotifications();
        await navigator.setAppBadge(notes.length || 1);
      }
    } catch {}
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    try { if (navigator.clearAppBadge) await navigator.clearAppBadge(); } catch {}
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        client.postMessage({ type: 'yingli-navigate', url: target });
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});

// Browser rotated/expired the push subscription: re-register the new
// one with the server (and drop the old endpoint) so notifications
// keep flowing without the user revisiting settings.
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    try {
      let sub = e.newSubscription || null;
      if (!sub) {
        const key = e.oldSubscription?.options?.applicationServerKey;
        sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          ...(key ? { applicationServerKey: key } : {}),
        });
      }
      await fetch('/api/push/subscribe', { method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON() }) });
      const oldEndpoint = e.oldSubscription?.endpoint;
      if (oldEndpoint && oldEndpoint !== sub.endpoint)
        await fetch('/api/push/unsubscribe', { method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: oldEndpoint }) }).catch(() => {});
    } catch {}
  })());
});
