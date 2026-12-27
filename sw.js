// Keeps the app, the lot lines and the map pictures usable with weak or no signal.
const APP = 'app-v1', NEXT = 'app-next', PICTURES = 'pictures-v2'; // app.js opens the picture cache by the same name
const LIB = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl';
const SHELL = ['./', 'style.css', 'app.js', 'geo.js', 'pictures.js', 'manifest.webmanifest', 'data/parcels.geojson', 'icon-180.png', `${LIB}.js`, `${LIB}.css`];

// A new version waits in NEXT, complete, until the app is next opened. So an open app never gets a mix of two versions.
const COMPLETE = 'complete';
let turn = Promise.resolve();
const inTurn = (job) => (turn = turn.then(job, job));

const stage = (files, fresh) => inTurn(async () => {
  const next = await caches.open(NEXT);
  await next.delete(COMPLETE);
  await Promise.all(files.map((f, n) => next.put(f, fresh[n])));
  await next.put(COMPLETE, new Response('yes'));
});

const switchToNext = () => inTurn(async () => {
  if (!(await caches.has(NEXT))) return;
  const next = await caches.open(NEXT);
  if (!(await next.match(COMPLETE))) return;
  const app = await caches.open(APP);
  await Promise.all((await next.keys()).map(async (k) => app.put(k, await next.match(k))));
  await caches.delete(NEXT);
});

async function download(files) {
  return Promise.all(files.map(async (f) => {
    const r = await fetch(f, { cache: 'no-cache', signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
    return f.startsWith('https:') ? r : new Response(await r.blob(), { headers: r.headers }); // the library keeps its original form, for its integrity check
  }));
}

self.addEventListener('install', (e) => {
  e.waitUntil(download(SHELL).then((fresh) => stage(SHELL, fresh)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => ![APP, NEXT, PICTURES].includes(k)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Opens from the saved copy at once, however weak the signal. Updates show the next time the app opens.
async function appFile(req, opening) {
  if (opening) await switchToNext().catch(() => {});
  const saved = await (await caches.open(APP)).match(req, { ignoreSearch: true }) || await caches.match(req, { ignoreSearch: true });
  return saved || fetch(req);
}

async function refresh() {
  const files = SHELL.filter((f) => !f.startsWith('https:'));
  await stage(files, await download(files));
}

// Pictures never change, so a saved one is always right.
async function picture(req) {
  const cache = await caches.open(PICTURES), saved = await cache.match(req.url);
  if (saved) return saved;
  const r = await fetch(req);
  if (r.status === 200 && r.headers.get('content-type')?.startsWith('image/')) await cache.put(req.url, r.clone()).catch(() => {}); // phone full? still show it
  return r;
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  const opening = e.request.mode === 'navigate';
  if (url.href.startsWith(new URL('pictures/', location.href).href)) e.respondWith(picture(e.request));
  else if (url.origin === location.origin || url.href.startsWith(LIB)) {
    const answer = appFile(e.request, opening);
    e.respondWith(answer);
    if (opening) e.waitUntil(answer.then(refresh).catch(() => {}));
  }
});
