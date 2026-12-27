import { contains, locate, bounds, acres, distance, M_TO_FT } from './geo.js';
import { AREA, PICTURES } from './pictures.js';

const $ = (id) => document.getElementById(id);
const HERE = new URL('pictures/', location.href).href; // every map picture comes with the app
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=='; // see-through
const EMPTY = { type: 'FeatureCollection', features: [] };
const remember = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private browsing */ } },
};

let map, lots = [], homeLots = [], me = null, watchId = null, following = false;
let selected = null, sureId = null, wakeLock = null, ruler = null;

// ---------- lots ----------
const feet = (m) => `${Math.round(m * M_TO_FT).toLocaleString()} ft`;
const name = ({ properties: p }) => (p.lot ? [p.lot, p.sub].filter(Boolean).join(', ') : p.addr || `Parcel ${p.id}`);
function details(f) {
  const { lot, addr, acres: listed } = f.properties;
  const size = listed || acres(f.geometry);
  return [lot && addr, `${size.toFixed(size < 10 ? 2 : 1)} acres`].filter(Boolean).join(' · ');
}

function mark(id, key, on) {
  if (id != null) map.setFeatureState({ source: 'lots', id }, { [key]: on });
}

function select(f) {
  mark(selected?.properties.id, 'selected', false);
  selected = f;
  mark(selected?.properties.id, 'selected', true);
  render();
}

// ---------- card ----------
function show(kicker, title, sub, note, lot) {
  document.querySelector('.card').hidden = !title; // nothing to say, no card
  $('kicker').textContent = kicker;
  $('title').textContent = title;
  $('sub').textContent = sub || '';
  $('owner').textContent = lot?.properties.owner || '';
  $('note').textContent = note || '';
  $('close').hidden = !selected && !ruler;
}

function render() {
  if (ruler) return showRuler();
  if (selected) return show('', name(selected), details(selected), '', selected);
  if (!me) return show('', '');
  const at = locate(lots, me.p, me.acc);
  if (at.certain) return show('', name(at.lot), details(at.lot), '', at.lot);
  if (at.lot) { // close to a line: show the likely lot and owner, and say who else's it could be
    const others = at.possible.filter((f) => f !== at.lot).slice(0, 2).map(name).join(' or ');
    return show('', name(at.lot), details(at.lot), others && `Could also be ${others}`, at.lot);
  }
  if (at.possible.length) {
    const names = at.possible.slice(0, 3).map(name);
    const text = names.length > 1 ? `Could be ${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : `Closest lot is ${names[0]}`;
    return show('', text);
  }
  show('', '');
}

// ---------- GPS ----------
const dot = document.createElement('div');
dot.className = 'dot';
dot.innerHTML = '<div class="heading" hidden></div>';
let marker;

const onMap = ([x, y]) => x > AREA[0] && x < AREA[2] && y > AREA[1] && y < AREA[3];

function setFollowing(on) {
  following = on;
  if (on) keepAwake(); else wakeLock?.release().catch(() => {});
  render();
}

function onFix({ coords }) {
  if (!map?.getSource('ruler')) return; // map still starting; the next fix is a second away
  me = { p: [coords.longitude, coords.latitude], acc: coords.accuracy, at: Date.now() };
  marker ??= new maplibregl.Marker({ element: dot }).setLngLat(me.p).addTo(map);
  marker.setLngLat(me.p);

  const at = locate(lots, me.p, me.acc), id = at.lot?.properties.id ?? null;
  // Walking onto a different lot takes the card back from one you tapped. Waits until GPS is sure, so it can't flicker at a line.
  if (at.certain && id !== sureId) {
    if (sureId != null && selected) select(null);
    sureId = id;
  }

  if (following && onMap(me.p)) map.easeTo({ center: me.p, duration: 600 });
  remember.set('gpsDenied', 'no');
  $('alert').hidden = true;
  pinRulerStart();
  drawRuler();
  render();
}

function onGpsError(err) {
  const text = err.code === 1
    ? 'Location is off. Turn on: Settings > Privacy & Security > Location Services > Safari Websites, with Precise on.'
    : 'No GPS signal yet. Try the open.';
  let quiet = false;
  if (err.code === 1) {
    stopGps();
    setFollowing(false);
    quiet = !ruler && remember.get('gpsDenied') === 'yes'; // explain once, not at every launch
    remember.set('gpsDenied', 'yes');
  }
  $('alert').textContent = text;
  $('alert').hidden = quiet;
  if (ruler && !ruler.from) { ruler.noGps = true; render(); }
}

function startGps() {
  if (!('geolocation' in navigator)) return onGpsError({ code: 2 });
  if (watchId != null) return;
  watchId = navigator.geolocation.watchPosition(onFix, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

function stopGps() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

// The screen stays on only while the map is following you, to save battery.
async function keepAwake() {
  try {
    wakeLock = await navigator.wakeLock?.request('screen');
    if (!following) wakeLock?.release();
  } catch { /* low battery or unsupported */ }
}

// iOS pauses GPS in the background, so restart it when the app comes back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { wakeLock?.release().catch(() => {}); return; }
  if (!map) return;
  stopGps();
  startGps();
  savePictures();
  if (following) keepAwake();
});

// ---------- compass ----------
const beam = dot.firstChild;
let turned = 0, compassOn = false, compassAsked = false;

// The map always has north up, so the phone's heading is also the pointer's angle.
function point(heading) {
  const aim = heading + (screen.orientation?.angle ?? 0); // allow for the phone being held sideways
  turned += ((((aim - turned) % 360) + 540) % 360) - 180; // take the short way round, so north doesn't spin it
  beam.style.transform = `rotate(${turned.toFixed(1)}deg)`;
  beam.hidden = false;
}

function listenToCompass() {
  if (compassOn) return;
  compassOn = true;
  addEventListener('deviceorientation', (e) => { // iPhone
    if (typeof e.webkitCompassHeading !== 'number') return;
    if (e.webkitCompassAccuracy < 0) beam.hidden = true; else point(e.webkitCompassHeading);
  });
  addEventListener('deviceorientationabsolute', (e) => { if (e.alpha != null) point(360 - e.alpha); }); // Android
}

// iPhones share the compass only after a touch, and only if the person agrees. So ask at the very first touch,
// whether that is a tap or moving the map.
function askForCompass(e) {
  if (compassOn || compassAsked) return;
  if (remember.get('compass') === 'no' && !e.target.closest?.('.card')) return; // they said no; only a card tap asks again
  compassAsked = true;
  DeviceOrientationEvent.requestPermission().then((answer) => {
    remember.set('compass', answer === 'granted' ? 'yes' : 'no');
    if (answer === 'granted') listenToCompass();
  }).catch(() => { compassAsked = false; });
}
if (typeof window.DeviceOrientationEvent?.requestPermission === 'function') {
  let moved = false;
  document.addEventListener('click', askForCompass, true);
  document.addEventListener('touchstart', () => { moved = false; }, { capture: true, passive: true });
  document.addEventListener('touchmove', () => { moved = true; }, { capture: true, passive: true });
  document.addEventListener('touchend', (e) => { if (moved) askForCompass(e); }, true); // a still touch is a tap, handled above
  // Already allowed since the app was last fully closed? Then no touch is needed. Otherwise this is refused without a word.
  DeviceOrientationEvent.requestPermission().then((answer) => { if (answer === 'granted') listenToCompass(); }).catch(() => {});
} else listenToCompass();

// ---------- measuring ----------
// Starts where you stand. The other end follows you as you walk, until you tap a spot on the map.
const GOOD_FIX = 15, BEST_BY = 8000; // take the first fix within 15 m, or the best there is after 8 seconds
const startPin = document.createElement('div'), endPin = document.createElement('div');
startPin.className = 'start-pin';
endPin.className = 'end-pin';
let startMarker, endMarker;

function startRuler() {
  if (selected) select(null);
  ruler = { from: null, acc: 0, to: null, noGps: false, asked: Date.now() };
  $('measure').textContent = 'done';
  $('measure').setAttribute('aria-pressed', 'true');
  setFollowing(true); // keep the map with you as you walk; tapping or dragging the map frees it
  if (!me || Date.now() - me.at > 10000) stopGps(); // an old position could be somewhere else, so ask again
  startGps();
  pinRulerStart();
  setTimeout(() => { pinRulerStart(); render(); }, BEST_BY + 50);
  render();
}

function pinRulerStart() {
  if (!ruler || ruler.from || !me || Date.now() - me.at > 10000) return;
  if (!onMap(me.p)) { ruler.noGps = ruler.away = true; return render(); } // too far away to show, so both ends are tapped
  if (me.acc > GOOD_FIX && Date.now() - ruler.asked < BEST_BY) return;
  setRulerStart(me.p, me.acc);
}

function setRulerStart(p, acc) {
  Object.assign(ruler, { from: p, acc });
  startMarker ??= new maplibregl.Marker({ element: startPin });
  startMarker.setLngLat(p).addTo(map);
  map.easeTo({ center: p, zoom: Math.max(map.getZoom(), 17), duration: 600 });
  drawRuler();
}

function setRulerEnd(p) {
  setFollowing(false);
  ruler.to = p;
  if (!endMarker) {
    endMarker = new maplibregl.Marker({ element: endPin, draggable: true }).setLngLat(p);
    endMarker.on('drag', () => { if (ruler) { ruler.to = endMarker.getLngLat().toArray(); drawRuler(); render(); } });
  }
  endMarker.setLngLat(p).addTo(map);
  drawRuler();
}

const rulerEnd = () => ruler?.to || (ruler?.acc ? me?.p : null);

function drawRuler() {
  const end = rulerEnd();
  map.getSource('ruler').setData(ruler?.from && end
    ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [ruler.from, end] } } : EMPTY);
  if (ruler?.to) endPin.dataset.feet = feet(distance(ruler.from, end));
}

function endRuler() {
  ruler = null;
  startMarker?.remove();
  endMarker?.remove();
  $('measure').textContent = 'distance';
  $('measure').setAttribute('aria-pressed', 'false');
  drawRuler();
  render();
}

function showRuler() {
  const { from, to, noGps } = ruler, end = rulerEnd();
  if (!from) {
    return noGps ? show('', 'Tap the map', '', ruler.away ? 'You are too far away to start from where you are.' : 'Your location is not available right now.')
      : show('', 'Finding where you are', '', 'Hold still for a few seconds.');
  }
  if (!end) return show('', 'Now tap where to measure to');
  const m = distance(from, end);
  if (!to && m < 3) return show('', 'Start is set where you are', '', 'Walk away, or tap the map to measure to a spot.');
  const yards = Math.round(m * M_TO_FT / 3).toLocaleString(), miles = (m * M_TO_FT / 5280).toFixed(2);
  show('', feet(m), `${yards} yards · ${miles} miles`,
    to ? 'Drag or Tap' : 'Keep walking, or tap the map to measure to a spot.');
}

// ---------- controls ----------
$('measure').addEventListener('click', () => (ruler ? endRuler() : startRuler()));
// Tapping the card for the lot you are on zooms to you and follows until you drag the map.
document.querySelector('.card').addEventListener('click', (e) => {
  if (!me || selected || ruler || e.target.closest('#close')) return;
  setFollowing(true);
  map.easeTo({ center: me.p, zoom: Math.max(map.getZoom(), 17), duration: 600 });
});
$('close').addEventListener('click', (e) => (e.stopPropagation(), ruler ? endRuler() : select(null)));
$('base').addEventListener('click', () => setBase($('base').dataset.now === 'aerial' ? 'topo' : 'aerial'));

const COMMON = ['in', ['get', 'owner'], ['literal', ['Trustees of Aspenhof', 'Aspenhof Trustees', 'Aspenhof Corp']]]; // their lots get pale green borders

function setBase(kind) {
  const aerial = kind !== 'topo';
  for (const id of ['wide', 'near', 'close']) map.setLayoutProperty(id, 'visibility', aerial ? 'visible' : 'none');
  map.setLayoutProperty('topo', 'visibility', aerial ? 'none' : 'visible');
  map.setPaintProperty('lots-line', 'line-color', aerial ? '#ffd23f' : '#a3341b');
  map.setPaintProperty('lots-fill', 'fill-color', aerial ? '#ffffff' : '#000000'); // white wouldn't show on the street map
  map.setPaintProperty('lots-casing', 'line-opacity', aerial ? 0.65 : ['case', COMMON, 0.65, 0]); // pale green needs a dark edge on the light street map
  $('base').dataset.now = aerial ? 'aerial' : 'topo';
  $('base').textContent = aerial ? 'map' : 'sat';
  remember.set('base', $('base').dataset.now);
}

function showNeighborhood() {
  if (homeLots.length) map.fitBounds(bounds(homeLots.map((f) => f.geometry)), { padding: { top: 70, bottom: 130, left: 30, right: 30 }, duration: 0 });
}

// ---------- offline ----------
function showSaved(done) {
  const bar = $('saving'), percent = 100 * done / PICTURES.length;
  if (!bar) return;
  bar.hidden = done >= PICTURES.length;
  bar.setAttribute('aria-valuenow', Math.floor(percent));
  bar.lastElementChild.style.clipPath = `inset(0 ${100 - percent}% 0 0)`;
}

// Fetching a picture makes sw.js keep it, so fetch each one once, widest views first. One that fails goes to the back of
// the line and is tried again, less often while the signal stays bad. If the app closes, it carries on from there next time.
async function fetchPictures() {
  if (!navigator.serviceWorker?.controller) return; // comes back here when sw.js takes over
  navigator.storage?.persist?.().catch(() => {}); // ask the phone not to clear them
  const cache = await caches.open('pictures-v2'), saved = new Set((await cache.keys()).map((r) => r.url));
  const left = PICTURES.map((p) => `${HERE}${p}.jpg`).filter((url) => !saved.has(url));
  let done = PICTURES.length - left.length;
  showSaved(done);
  const next = async () => {
    for (let url, pause = 2; (url = left.shift());) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
        await res.blob();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch {
        left.push(url);
        await new Promise((ok) => setTimeout(ok, pause * 1000));
        pause = Math.min(pause * 2, 60);
        continue;
      }
      pause = 2;
      // Not kept? The phone is full, or an older sw.js is still in charge. Don't download the rest for nothing.
      if (await cache.match(url)) showSaved(++done); else left.length = 0;
    }
  };
  await Promise.all([next(), next(), next()]); // leaves room for the pictures on screen
}
let saving = null;
const savePictures = () => (saving ??= fetchPictures().catch(() => {}).finally(() => { saving = null; }));
navigator.serviceWorker?.addEventListener('controllerchange', () => Promise.resolve(saving).then(savePictures));

// ---------- start ----------
// On weak signal a download can stall without failing, so give up on it and try again.
async function loadLots() {
  for (let left = 3; ; ) {
    try {
      const res = await fetch('data/parcels.geojson', { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`Lot data: HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (--left === 0) throw err;
    }
  }
}

// MapLibre opens the imagery credit once its text arrives. Close it that one time; the "i" button still opens it.
function closeCredit() {
  const credit = document.querySelector('.maplibregl-ctrl-attrib');
  const close = () => {
    if (!credit.classList.contains('maplibregl-compact-show')) return;
    watcher.disconnect();
    credit.classList.remove('maplibregl-compact-show');
    credit.removeAttribute('open');
  };
  const watcher = new MutationObserver(close);
  watcher.observe(credit, { attributes: true, attributeFilter: ['class'] });
  close();
}

// Lot labels are drawn on the phone, because the map's own text can only use downloaded fonts, and Helvetica isn't one.
function drawLabel(text) {
  const size = 13, line = 16, edge = 2, ratio = Math.max(2, Math.ceil(devicePixelRatio));
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const font = () => { ctx.font = `${size}px ${getComputedStyle(document.body).fontFamily}`; };
  font();
  const rows = [];
  for (const word of text.split(' ')) { // long addresses wrap
    const longer = rows.length ? `${rows.at(-1)} ${word}` : word;
    if (rows.length && ctx.measureText(longer).width <= size * 8) rows[rows.length - 1] = longer; else rows.push(word);
  }
  const w = Math.ceil(Math.max(...rows.map((r) => ctx.measureText(r).width))) + edge * 2, h = rows.length * line + edge * 2;
  Object.assign(ctx.canvas, { width: w * ratio, height: h * ratio }); // also resets the context
  ctx.scale(ratio, ratio);
  font();
  Object.assign(ctx, { textAlign: 'center', textBaseline: 'middle', lineJoin: 'round', lineWidth: 3.2, strokeStyle: '#1a1405', fillStyle: '#ffffff' });
  for (const paint of ['strokeText', 'fillText']) rows.forEach((r, i) => ctx[paint](r, w / 2, edge + line * (i + 0.5)));
  return [ctx.getImageData(0, 0, w * ratio, h * ratio), { pixelRatio: ratio }];
}

async function start() {
  const data = await loadLots();
  lots = data.features;
  homeLots = lots.filter((f) => f.properties.sub === data.home);
  if (!homeLots.length) homeLots = lots;
  $('sample').hidden = !data.sample;

  const raster = (kind, tileSize, minzoom, maxzoom, attribution) => ({ type: 'raster', tiles: [`${HERE}${kind}/{z}/{x}/{y}.jpg`], tileSize, minzoom, maxzoom, bounds: AREA, attribution });
  const STATE = 'Imagery: <a href="https://msdis.missouri.edu" target="_blank" rel="noopener">MSDIS</a>, <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>';
  const included = new Set(PICTURES);
  const wide = (a, b, c) => ['interpolate', ['linear'], ['zoom'], 13, a, 16, b, 19, c];
  map = new maplibregl.Map({
    container: 'map',
    center: [-91.1515, 38.7014], zoom: 15, maxZoom: 20.5, maxPitch: 0, dragRotate: false, maxBounds: AREA,
    attributionControl: { compact: true },
    transformRequest: (url) => ({ url: url.startsWith(HERE) && !included.has(url.slice(HERE.length, -4)) ? BLANK : url }),
    style: {
      version: 8,
      sources: {
        wide: raster('sat', 512, 12, 15, STATE),
        near: raster('sat', 512, 16, 17, STATE),
        close: raster('sat', 512, 18, 18, STATE),
        topo: raster('map', 256, 13, 16, 'Map: USGS'),
        lots: { type: 'geojson', data, promoteId: 'id' },
        labels: { type: 'geojson', data },
        ruler: { type: 'geojson', data: EMPTY },
      },
      layers: [
        { id: 'wide', type: 'raster', source: 'wide' },
        { id: 'near', type: 'raster', source: 'near' }, // Aspenhoff and Coventry; around them the wide photos show through
        { id: 'close', type: 'raster', source: 'close' }, // Aspenhoff only
        { id: 'topo', type: 'raster', source: 'topo', layout: { visibility: 'none' } },
        { id: 'lots-fill', type: 'fill', source: 'lots', paint: {
          'fill-color': '#ffffff',
          'fill-opacity': ['case', ['boolean', ['feature-state', 'selected'], false], 0.16, 0] } }, // only a tapped lot is shaded
        { id: 'lots-casing', type: 'line', source: 'lots', paint: { 'line-color': '#1a1405', 'line-opacity': 0.65, 'line-width': wide(1.5, 4, 7) } },
        { id: 'lots-line', type: 'line', source: 'lots', paint: { 'line-color': '#ffd23f', 'line-width': wide(0.7, 2, 3.5) } },
        { id: 'common-line', type: 'line', source: 'lots', filter: COMMON, paint: { 'line-color': '#98fb98', 'line-width': wide(0.7, 2, 3.5) } }, // on top, because neighbors share these borders
        { id: 'lots-label', type: 'symbol', source: 'labels', minzoom: 15.5,
          layout: { 'icon-image': ['coalesce', ['get', 'lot'], ['get', 'addr'], ''] } },
        { id: 'ruler-casing', type: 'line', source: 'ruler', layout: { 'line-cap': 'round' }, paint: { 'line-color': '#1a1405', 'line-width': 7, 'line-opacity': 0.75 } },
        { id: 'ruler-line', type: 'line', source: 'ruler', paint: { 'line-color': '#ffffff', 'line-width': 3.5, 'line-dasharray': [2.2, 1] } },
      ],
    },
  });
  map.on('styleimagemissing', ({ id }) => { if (id && !map.hasImage(id)) map.addImage(id, ...drawLabel(id)); });
  map.touchZoomRotate.disableRotation();
  closeCredit();
  map.on('dragstart', () => setFollowing(false));
  map.on('click', (e) => {
    $('alert').hidden = true;
    if (ruler) { // taps measure instead of picking a lot
      const p = e.lngLat.toArray();
      if (ruler.from) setRulerEnd(p); else if (ruler.noGps) setRulerStart(p, 0);
      return render();
    }
    const p = e.lngLat.toArray(); // looked up in the lot data, so a tap works even before the lots are drawn
    select(lots.filter((f) => contains(f.geometry, p)).at(-1) ?? null);
  });
  await map.once('style.load'); // 'load' would wait for every tile, and one can stall on weak signal
  setBase(remember.get('base'));
  showNeighborhood();
  render();
  document.body.dataset.ready = 'yes';
  startGps(); // on whenever the app is open
  savePictures();
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
start().catch((err) => {
  console.error(err);
  $('alert').textContent = 'The map could not load. Check your connection and reopen.';
  $('alert').hidden = false;
});
