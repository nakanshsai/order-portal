/*
 * Keeps a copy of the portal's own files in the browser, so that it opens and can explain itself
 * without internet, or while the server is starting. Orders, products and anything else from /api
 * are never kept. The server adds VERSION and FILES above this line.
 */
const CACHE = `portal-${VERSION}`;
const PATIENCE = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll(FILES.map((file) => new Request(file, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names.filter((name) => name.startsWith('portal-') && name !== CACHE).map((name) => caches.delete(name))))
    .then(() => self.clients.claim()));
});

/** The newest version from the server, or the saved copy if the server can't give it soon. */
async function answer(request, path) {
  const saved = await caches.match(path, { cacheName: CACHE });
  if (saved && /^\/(brand|fonts)\//.test(path)) return saved; // A changed logo or font comes with a new version.
  const fresh = fetch(request);
  fresh.catch(() => {}); // It may fail after the saved copy has already been used.
  if (!saved) return fresh;
  const slow = new Promise((resolve) => { setTimeout(resolve, PATIENCE, saved.clone()); });
  try {
    const response = await Promise.race([fresh, slow]);
    return response.status < 500 ? response : saved;
  } catch {
    return saved;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== 'GET' || origin !== location.origin || pathname.startsWith('/api/')) return;
  const opening = request.mode === 'navigate';
  const path = !opening ? pathname : /^\/admin\/?$/.test(pathname) ? '/admin' : '/';
  if (opening || FILES.includes(path)) event.respondWith(answer(request, path));
});
