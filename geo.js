// Pure geometry helpers. Points are [lng, lat]; distances are meters.
const RAD = Math.PI / 180;
// Meters per degree of longitude and latitude on the WGS84 ellipsoid (what GPS uses).
// A round-Earth figure is off by about 2 ft per 1,000 ft here, too much for a measuring tool.
function scale(lat) {
  const a = lat * RAD;
  return [111412.84 * Math.cos(a) - 93.5 * Math.cos(3 * a) + 0.118 * Math.cos(5 * a),
    111132.954 - 559.822 * Math.cos(2 * a) + 1.175 * Math.cos(4 * a)];
}
export const M_TO_FT = 3.280839895;
const M2_PER_ACRE = 4046.8564224;

export function polygonsOf(geom) {
  if (geom?.type === 'Polygon') return [geom.coordinates];
  if (geom?.type === 'MultiPolygon') return geom.coordinates;
  return [];
}

function inRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Straight-line ground distance; good to well under a foot over a few miles.
export function distance(a, b) {
  const [kx, ky] = scale((a[1] + b[1]) / 2);
  return Math.hypot((b[0] - a[0]) * kx, (b[1] - a[1]) * ky);
}

export function contains(geom, p) {
  return polygonsOf(geom).some(([outer, ...holes]) =>
    inRing(p, outer) && !holes.some((h) => inRing(p, h)));
}

// Distance to the closest boundary segment, on a flat plane centered at p.
// At lot scale the flattening error is far below GPS error.
export function metersToEdge(geom, p) {
  const [kx, ky] = scale(p[1]);
  let best = Infinity;
  for (const rings of polygonsOf(geom)) for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const ax = (ring[i - 1][0] - p[0]) * kx, ay = (ring[i - 1][1] - p[1]) * ky;
      const dx = (ring[i][0] - p[0]) * kx - ax, dy = (ring[i][1] - p[1]) * ky - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}

export function bounds(geoms) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const g of geoms) for (const rings of polygonsOf(g)) for (const [x, y] of rings[0]) {
    w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y);
  }
  return [w, s, e, n];
}

export function acres(geom) {
  let m2 = 0;
  for (const rings of polygonsOf(geom)) rings.forEach((ring, r) => {
    const [x0, y0] = ring[0], [kx, ky] = scale(y0);
    let a = 0;
    for (let i = 1; i < ring.length; i++) {
      a += (ring[i - 1][0] - x0) * kx * (ring[i][1] - y0) * ky
         - (ring[i][0] - x0) * kx * (ring[i - 1][1] - y0) * ky;
    }
    m2 += (r === 0 ? 1 : -1) * Math.abs(a / 2);
  });
  return m2 / M2_PER_ACRE;
}

// Not used any more. Versions of app.js from before December 26, 2026 import these two, and while a phone updates, the
// old app.js can briefly run with this file.
export function circle([lng, lat], radius, steps = 64) {
  const [kx, ky] = scale(lat), ring = [];
  for (let i = 0; i <= steps; i++) {
    const a = ((i % steps) / steps) * 2 * Math.PI;
    ring.push([lng + (radius * Math.cos(a)) / kx, lat + (radius * Math.sin(a)) / ky]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}
export function widen([w, s, e, n], meters) {
  const [kx, ky] = scale((s + n) / 2), x = meters / kx, y = meters / ky;
  return [w - x, s - y, e + x, n + y];
}

// Which lot is p on, and which lots could it be on given the GPS error radius?
export function locate(lots, p, accuracy) {
  const [kx, ky] = scale(p[1]);
  let lot = null, edge = Infinity;
  const possible = [];
  for (const f of lots) {
    f.bbox ??= bounds([f.geometry]);
    const [w, s, e, n] = f.bbox;
    const padX = accuracy / kx, padY = accuracy / ky;
    if (p[0] < w - padX || p[0] > e + padX || p[1] < s - padY || p[1] > n + padY) continue;
    const inside = contains(f.geometry, p);
    const d = metersToEdge(f.geometry, p);
    if (inside) lot = f;
    if (inside || d <= accuracy) { possible.push({ lot: f, d: inside ? 0 : d }); edge = Math.min(edge, d); }
  }
  possible.sort((a, b) => a.d - b.d);
  return { lot, edge, possible: possible.map((c) => c.lot), certain: !!lot && edge > accuracy };
}
