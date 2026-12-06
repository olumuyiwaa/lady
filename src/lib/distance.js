/**
 * Road distance and drive time through Google's Routes API (computeRouteMatrix),
 * the replacement for the legacy Distance Matrix API, which new Google Cloud
 * projects can no longer enable.
 *
 *   GOOGLE_DISTANCE_MATRIX_API_KEY   a key with the "Routes API" enabled (GOOGLE_ROUTES_API_KEY
 *                                    works too). Without it every function here returns null
 *                                    and callers fall back to their own estimate.
 *
 * Results are cached (in memory, and in Redis when REDIS_URL is set) because the
 * same few hundred addresses are measured again and again: every quote with a
 * travel fee, every "Plan the day", every dispatch suggestion. Roads do not move,
 * so a pair stays valid for a long time. Coordinates are rounded to 4 decimals
 * (about 11 m) for the cache key.
 *
 * Nothing here ever throws: a routing outage must not block a booking.
 */
const logger = require('../config/logger');
const { postJson } = require('./providers/http');

const ROUTES_URL = 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix';

const TTL_SECONDS = 14 * 24 * 60 * 60;
const MEMORY_MAX = 5000;
const REQUEST_TIMEOUT_MS = 4000;
// Blocks of 10 x 10 stay well inside the API's per-request element limits.
const MAX_ELEMENTS = 100;

const memory = new Map(); // key -> { at, value }

const r4 = (n) => Math.round(Number(n) * 1e4) / 1e4;
const keyOf = (a, b) => `dm:${r4(a.lat)},${r4(a.lng)}>${r4(b.lat)},${r4(b.lng)}`;
const valid = (p) => !!p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));
const apiKey = () => process.env.GOOGLE_DISTANCE_MATRIX_API_KEY || process.env.GOOGLE_ROUTES_API_KEY || '';

const waypoint = (p) => ({ waypoint: { location: { latLng: { latitude: Number(p.lat), longitude: Number(p.lng) } } } });

/**
 * One computeRouteMatrix call. Returns rows[a][b] = { distanceMeters, durationSeconds }
 * or null for a pair without a route. Free-flowing road time (no live traffic), the
 * cheapest tier. Throws on HTTP/network errors; callers catch.
 */
async function routeMatrix(origins, dests, key) {
  const data = await postJson(ROUTES_URL, {
    headers: {
      'X-Goog-Api-Key': key,
      'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,distanceMeters,status,condition',
    },
    body: { origins: origins.map(waypoint), destinations: dests.map(waypoint), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' },
    timeoutMs: REQUEST_TIMEOUT_MS,
    label: 'Routes API',
  });
  const rows = origins.map(() => dests.map(() => null));
  // The answer is an array in any order: match by index. A failed element carries a non-empty status.
  for (const el of Array.isArray(data) ? data : []) {
    if (!el || (el.status && el.status.code) || el.condition !== 'ROUTE_EXISTS') continue;
    const seconds = parseFloat(String(el.duration || '').replace('s', ''));
    if (!Number.isFinite(seconds) || !Number.isFinite(el.distanceMeters)) continue;
    if (rows[el.originIndex]) rows[el.originIndex][el.destinationIndex] = { distanceMeters: el.distanceMeters, durationSeconds: Math.round(seconds) };
  }
  return rows;
}

function memGet(key) {
  const hit = memory.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > TTL_SECONDS * 1000) {
    memory.delete(key);
    return undefined;
  }
  return hit.value;
}

function memSet(key, value) {
  if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value); // oldest first
  memory.set(key, { at: Date.now(), value });
}

async function cacheGet(key) {
  const local = memGet(key);
  if (local) return local;
  try {
    const shared = await require('./cache').get(key);
    if (shared && Number.isFinite(shared.distanceMeters)) {
      memSet(key, shared);
      return shared;
    }
  } catch (e) {
    /* Redis is optional */
  }
  return null;
}

async function cacheSet(key, value) {
  memSet(key, value);
  try {
    await require('./cache').set(key, value, TTL_SECONDS);
  } catch (e) {
    /* Redis is optional */
  }
}

/** Is a routing key configured? (Callers use this to say "road" or "estimate".) */
function isEnabled() {
  return !!apiKey();
}

/**
 * Driving distance and time between two points.
 * @param {{lat:number,lng:number}} origin
 * @param {{lat:number,lng:number}} destination
 * @returns {Promise<{distanceMeters:number, durationSeconds:number}|null>}
 */
async function distanceAndDuration(origin, destination) {
  const key = apiKey();
  if (!key || !valid(origin) || !valid(destination)) return null;
  const ck = keyOf(origin, destination);
  const cached = await cacheGet(ck);
  if (cached) return cached;
  try {
    const rows = await routeMatrix([origin], [destination], key);
    const value = rows[0][0];
    if (!value) return null;
    await cacheSet(ck, value);
    return value;
  } catch (e) {
    logger.warn('routes request failed', { error: e.message });
    return null;
  }
}

/**
 * Drive distance and time for every ordered pair of `points`, as a lookup.
 * Pairs already cached cost nothing; the rest go out in as few requests as the
 * API allows. Pairs that cannot be routed (no key, API error, no road) are
 * simply missing from the result: the caller estimates those.
 *
 * @param {Array<{lat:number,lng:number}>} points
 * @param {{ maxPoints?: number }} [opts]  more points than this are not routed (cost guard)
 * @returns {Promise<{ get:(a,b)=>({distanceMeters,durationSeconds}|null), requests:number, routed:number }>}
 */
async function legMatrix(points, { maxPoints = 40 } = {}) {
  const none = { get: () => null, requests: 0, routed: 0 };
  const key = apiKey();
  if (!key) return none;

  // Unique points by cache precision.
  const seen = new Map();
  for (const p of points || []) if (valid(p)) seen.set(`${r4(p.lat)},${r4(p.lng)}`, { lat: Number(p.lat), lng: Number(p.lng) });
  const pts = [...seen.values()];
  if (pts.length < 2 || pts.length > maxPoints) return none;

  const found = new Map();
  const missing = []; // [i, j]
  for (let i = 0; i < pts.length; i++) {
    for (let j = 0; j < pts.length; j++) {
      if (i === j) continue;
      const hit = await cacheGet(keyOf(pts[i], pts[j]));
      if (hit) found.set(keyOf(pts[i], pts[j]), hit);
      else missing.push([i, j]);
    }
  }

  // Cover the missing pairs with blocks of origins x destinations of at most 10 x 10.
  const BLOCK = Math.floor(Math.sqrt(MAX_ELEMENTS));
  const blocks = new Map(); // "oi:dj" -> Set of "i,j"
  for (const [i, j] of missing) {
    const bk = `${Math.floor(i / BLOCK)}:${Math.floor(j / BLOCK)}`;
    if (!blocks.has(bk)) blocks.set(bk, []);
    blocks.get(bk).push([i, j]);
  }

  let requests = 0;
  for (const bk of blocks.keys()) {
    const [oi, dj] = bk.split(':').map(Number);
    const origins = pts.slice(oi * BLOCK, oi * BLOCK + BLOCK);
    const dests = pts.slice(dj * BLOCK, dj * BLOCK + BLOCK);
    try {
      requests += 1;
      const rows = await routeMatrix(origins, dests, key);
      for (let a = 0; a < origins.length; a++) {
        for (let b = 0; b < dests.length; b++) {
          const value = rows[a][b];
          if (!value || origins[a] === dests[b]) continue;
          const ck = keyOf(origins[a], dests[b]);
          found.set(ck, value);
          await cacheSet(ck, value);
        }
      }
    } catch (e) {
      logger.warn('route matrix block failed; those legs will be estimated', { error: e.message });
    }
  }

  return {
    requests,
    routed: found.size,
    get: (a, b) => (valid(a) && valid(b) ? found.get(keyOf(a, b)) || null : null),
  };
}

function _clearCache() {
  memory.clear();
}

module.exports = { distanceAndDuration, legMatrix, isEnabled, _clearCache };
