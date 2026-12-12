/* Baccarat Scoreboard - offline app shell */
const CACHE = 'baccarat-scoreboard-v18';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './roads.js',
  './reader.js',
  './app.js',
  './manifest.webmanifest',
  './audio/banker.mp3',
  './audio/player.mp3',
  './audio/tie.mp3',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* The shell (HTML, JS, CSS) is fetched NETWORK-FIRST so a new build can never be
   masked by a cached copy. Cache-first here served the PREVIOUS app.js after an
   update, which is why already-fixed behaviour (the table button naming the
   table it opens, no sheet fade) kept coming back as "still broken" on a phone
   that had visited before. Only the binary assets — audio and icons, which do
   not change between builds — stay cache-first. Everything falls back to the
   cache when the network is gone, so the app still works offline. */
const SHELL = /\.(?:html|js|css|webmanifest)$/i;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  const scopePath = new URL(self.registration.scope).pathname;
  const isShell = req.mode === 'navigate' || SHELL.test(new URL(req.url).pathname);

  if (isShell) {
    event.respondWith(
      fetch(req)
        .then(res => {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true })
          .then(hit => hit || caches.match(scopePath + 'index.html')))
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => {
      if (hit) return hit;
      return fetch(req).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
        return res;
      }).catch(() => caches.match(scopePath + 'index.html'));
    })
  );
});
