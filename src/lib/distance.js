/**
 * Road distance and drive time through the Google Distance Matrix API.
 *
 *   GOOGLE_DISTANCE_MATRIX_API_KEY   without it every function here returns null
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
const { Client } = require('@googlemaps/google-maps-services-js');
const logger = require('../config/logger');

const client = new Client({});

const TTL_SECONDS = 14 * 24 * 60 * 60;
const MEMORY_MAX = 5000;
const REQUEST_TIMEOUT_MS = 4000;
// The API accepts at most 25 origins, 25 destinations and 100 elements per request.
const MAX_ELEMENTS = 100;

const memory = new Map(); // key -> { at, value }

const r4 = (n) => Math.round(Number(n) * 1e4) / 1e4;
const keyOf = (a, b) => `dm:${r4(a.lat)},${r4(a.lng)}>${r4(b.lat)},${r4(b.lng)}`;
const valid = (p) => !!p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng));
const apiKey = () => process.env.GOOGLE_DISTANCE_MATRIX_API_KEY || '';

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
    const resp = await client.distancematrix({
      params: { origins: [`${origin.lat},${origin.lng}`], destinations: [`${destination.lat},${destination.lng}`], mode: 'driving', key },
      timeout: REQUEST_TIMEOUT_MS,
    });
    const elem = resp.data.rows && resp.data.rows[0] && resp.data.rows[0].elements && resp.data.rows[0].elements[0];
    if (!elem || elem.status !== 'OK') return null;
    const value = { distanceMeters: elem.distance.value, durationSeconds: elem.duration.value };
    await cacheSet(ck, value);
    return value;
  } catch (e) {
    logger.warn('distance matrix request failed', { error: e.message });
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
      const resp = await client.distancematrix({
        params: {
          origins: origins.map((p) => `${p.lat},${p.lng}`),
          destinations: dests.map((p) => `${p.lat},${p.lng}`),
          mode: 'driving',
          key,
        },
        timeout: REQUEST_TIMEOUT_MS,
      });
      const rows = resp.data.rows || [];
      for (let a = 0; a < origins.length; a++) {
        for (let b = 0; b < dests.length; b++) {
          const el = rows[a] && rows[a].elements && rows[a].elements[b];
          if (!el || el.status !== 'OK' || (origins[a] === dests[b])) continue;
          const value = { distanceMeters: el.distance.value, durationSeconds: el.duration.value };
          const ck = keyOf(origins[a], dests[b]);
          found.set(ck, value);
          await cacheSet(ck, value);
        }
      }
    } catch (e) {
      logger.warn('distance matrix block failed; those legs will be estimated', { error: e.message });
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
