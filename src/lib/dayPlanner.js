/**
 * Plans a day's jobs across cleaners to keep driving to a minimum.
 *
 * Jobs have fixed customer-chosen times, so the ORDER of a cleaner's day is set
 * by the clock; what can be optimised is WHO does each job. Two stages:
 *
 *  1. Greedy build. For every unassigned job (earliest first) each available
 *     cleaner is tried at the position in their day where it fits, and the
 *     cleaner for whom it adds the least driving wins. A customer's preferred
 *     cleaner is used whenever the job fits their day.
 *  2. Improvement. Local search over the movable jobs (the ones just proposed,
 *     plus already-assigned ones the caller marks `movable` when re-balancing):
 *     a job is moved to another cleaner, or two jobs are swapped, whenever that
 *     shortens total driving and every cleaner can still reach every stop on time.
 *     Each applied step cuts total driving by at least MIN_GAIN_METERS, so it
 *     always ends, and it never makes a plan longer than the greedy one.
 *
 * A job only fits when the cleaner can actually drive from the previous stop and
 * reach the next one on time. The planner is pure (no database); dispatch.plan.js
 * feeds it.
 *
 * Distances come from the optional `leg(a, b)` lookup (real road distance and
 * drive time, see lib/distance.js legMatrix). Where it has nothing, a leg is
 * straight-line x 1.3 at 30 km/h city speed. Stops without coordinates cost
 * nothing and are flagged as `approximate`.
 */
const { distanceMeters } = require('../utils/geo');

const ROAD_FACTOR = 1.3;
const CITY_KMH = 30;

function hasCoords(p) {
  return p && p.lat != null && p.lng != null;
}

/** Estimated road metres between two points, or null when either has no coordinates. */
function estimateMeters(a, b) {
  if (!hasCoords(a) || !hasCoords(b)) return null;
  return Math.round(distanceMeters(a.lat, a.lng, b.lat, b.lng) * ROAD_FACTOR);
}

function driveSeconds(meters) {
  return meters == null ? 0 : Math.round((meters / 1000 / CITY_KMH) * 3600);
}

/**
 * One leg: { meters, seconds, road }. `leg` is an optional lookup returning
 * { distanceMeters, durationSeconds } for a pair (or null); anything it does
 * not know is estimated. Returns null when either end has no coordinates.
 */
function legBetween(a, b, leg) {
  if (!hasCoords(a) || !hasCoords(b)) return null;
  const real = leg ? leg(a, b) : null;
  if (real && Number.isFinite(real.distanceMeters)) {
    const seconds = Number.isFinite(real.durationSeconds) ? real.durationSeconds : driveSeconds(real.distanceMeters);
    return { meters: Math.round(real.distanceMeters), seconds, road: true };
  }
  const meters = estimateMeters(a, b);
  return { meters, seconds: driveSeconds(meters), road: false };
}

/** Road metres between two points (real when `leg` knows the pair), or null without coordinates. */
function legMeters(a, b, leg) {
  const l = legBetween(a, b, leg);
  return l ? l.meters : null;
}

const ms = (d) => new Date(d).getTime();

/** Total road metres of a day's route (legs with unknown coordinates count as 0). */
function routeMeters(stops, leg) {
  const s = [...stops].sort((a, b) => ms(a.start) - ms(b.start));
  let total = 0;
  for (let i = 0; i < s.length - 1; i++) total += legMeters(s[i], s[i + 1], leg) || 0;
  return total;
}

/**
 * Cheapest feasible slot for `job` in a cleaner's sorted stops.
 * @returns {{ addedMeters:number, approximate:boolean } | null}  null if it does not fit
 */
function insertionCost(stops, job, leg) {
  const sorted = [...stops].sort((a, b) => ms(a.start) - ms(b.start));
  let prev = null;
  let next = null;
  for (const s of sorted) {
    if (ms(s.end) <= ms(job.start)) prev = s;
    else if (ms(s.start) >= ms(job.end)) {
      next = s;
      break;
    } else return null; // overlaps an existing stop
  }
  const toJob = prev ? legBetween(prev, job, leg) : null;
  const fromJob = next ? legBetween(job, next, leg) : null;
  if (prev && toJob && ms(prev.end) + toJob.seconds * 1000 > ms(job.start)) return null;
  if (next && fromJob && ms(job.end) + fromJob.seconds * 1000 > ms(next.start)) return null;
  const direct = prev && next ? legBetween(prev, next, leg) : null;
  const approximate = (prev && !toJob) || (next && !fromJob);
  const added = (toJob ? toJob.meters : 0) + (fromJob ? fromJob.meters : 0) - (direct ? direct.meters : 0);
  return { addedMeters: Math.max(0, added), approximate: !!approximate };
}

const MIN_GAIN_METERS = 300; // ignore changes too small to be worth a different cleaner
const MAX_IMPROVE_PASSES = 8;

/** Route length of a cleaner's stops, with `remove` taken out and `add` put in. */
function routeWith(stops, leg, { remove = [], add = [] } = {}) {
  const drop = new Set(remove.map((x) => x.id));
  return routeMeters([...stops.filter((x) => !drop.has(x.id)), ...add], leg);
}

/** Stops of a cleaner with some removed, as the list insertionCost expects. */
const without = (stops, ...gone) => stops.filter((x) => !gone.some((g) => g.id === x.id));

/**
 * Local search described in the header. Mutates `state` ({ id, stops }[]) and
 * returns { improvedMeters, gainByStop } where gainByStop maps a stop id to the
 * metres its moves saved.
 */
function improveRoutes(state, { movable, keepWith, isAvailable, leg }) {
  const gainByStop = new Map();
  let improvedMeters = 0;
  const canMove = (cleaner, stop) => movable.has(stop.id) && keepWith.get(stop.id) !== cleaner.id;
  const credit = (id, g) => gainByStop.set(id, (gainByStop.get(id) || 0) + g);

  for (let pass = 0; pass < MAX_IMPROVE_PASSES; pass++) {
    let changed = false;

    // Relocate: take one job off a cleaner and give it to another.
    for (const A of state) {
      for (const stop of [...A.stops]) {
        if (!canMove(A, stop)) continue;
        const rest = without(A.stops, stop);
        const aBefore = routeMeters(A.stops, leg);
        const aAfter = routeMeters(rest, leg);
        let best = null;
        for (const B of state) {
          if (B === A || !isAvailable(B.id, stop.id)) continue;
          if (!insertionCost(B.stops, stop, leg)) continue;
          const gain = aBefore + routeMeters(B.stops, leg) - (aAfter + routeMeters([...B.stops, stop], leg));
          if (gain >= MIN_GAIN_METERS && (!best || gain > best.gain)) best = { B, gain };
        }
        if (best) {
          A.stops = rest;
          best.B.stops = [...best.B.stops, stop];
          improvedMeters += best.gain;
          credit(stop.id, best.gain);
          changed = true;
        }
      }
    }

    // Swap: two cleaners trade one job each (helps when both days are tight).
    for (let i = 0; i < state.length; i++) {
      for (let j = i + 1; j < state.length; j++) {
        for (const x of [...state[i].stops]) {
          if (!canMove(state[i], x) || !state[i].stops.includes(x)) continue;
          for (const y of [...state[j].stops]) {
            if (!canMove(state[j], y) || !state[j].stops.includes(y)) continue;
            if (!isAvailable(state[j].id, x.id) || !isAvailable(state[i].id, y.id)) continue;
            const restI = without(state[i].stops, x);
            const restJ = without(state[j].stops, y);
            if (!insertionCost(restI, y, leg) || !insertionCost(restJ, x, leg)) continue;
            const before = routeMeters(state[i].stops, leg) + routeMeters(state[j].stops, leg);
            const after = routeMeters([...restI, y], leg) + routeMeters([...restJ, x], leg);
            const gain = before - after;
            if (gain < MIN_GAIN_METERS) continue;
            state[i].stops = [...restI, y];
            state[j].stops = [...restJ, x];
            improvedMeters += gain;
            credit(x.id, gain / 2);
            credit(y.id, gain / 2);
            changed = true;
            break;
          }
        }
      }
    }
    if (!changed) break;
  }
  return { improvedMeters, gainByStop };
}

/**
 * @param {Array<{id, stops:Array<{id,start,end,lat,lng,movable?:boolean,preferredCleanerId?:string}>}>} cleaners  existing day, per cleaner.
 *        A stop with `movable: true` may be given to another cleaner by the improvement stage.
 * @param {Array<{id,start,end,lat,lng,preferredCleanerId?:string}>} jobs   unassigned jobs
 * @param {{ isAvailable?: (cleanerId, jobId) => boolean, strategy?: 'cheapest'|'first', improve?: boolean, leg?: (a, b) => ({distanceMeters, durationSeconds}|null) }} [opts]
 *        `isAvailable` is asked about unassigned and movable jobs alike.
 */
function planDay(cleaners, jobs, { isAvailable = () => true, strategy = 'cheapest', improve = false, leg } = {}) {
  const state = cleaners.map((c) => ({ id: c.id, stops: [...c.stops] }));
  const origin = new Map();
  for (const c of cleaners) for (const st of c.stops) if (st.movable) origin.set(st.id, c.id);
  const assignments = [];
  const unassigned = [];

  for (const job of [...jobs].sort((a, b) => ms(a.start) - ms(b.start))) {
    let best = null;
    let fitting = 0;
    // The customer's own cleaner, when they are free and it fits their day.
    const preferred = job.preferredCleanerId ? state.find((c) => c.id === job.preferredCleanerId) : null;
    if (strategy === 'cheapest' && preferred && isAvailable(preferred.id, job.id)) {
      const cost = insertionCost(preferred.stops, job, leg);
      if (cost) best = { cleaner: preferred, cost, preferred: true };
    }
    for (const c of best ? [] : state) {
      if (!isAvailable(c.id, job.id)) continue;
      const cost = insertionCost(c.stops, job, leg);
      if (!cost) continue;
      fitting += 1;
      const better =
        !best ||
        (strategy === 'cheapest' &&
          (cost.addedMeters < best.cost.addedMeters ||
            (cost.addedMeters === best.cost.addedMeters && c.stops.length < best.cleaner.stops.length)));
      if (better) best = { cleaner: c, cost };
      if (strategy === 'first' && best) break;
    }
    if (!best) {
      unassigned.push({ bookingId: job.id, reason: 'NO_CLEANER_FITS' });
      continue;
    }
    best.cleaner.stops.push(job);
    assignments.push({
      bookingId: job.id,
      cleanerId: best.cleaner.id,
      addedMeters: best.cost.addedMeters,
      approximate: best.cost.approximate,
      alternatives: best.preferred ? 0 : fitting - 1,
      preferred: !!best.preferred,
    });
  }

  let improvedMeters = 0;
  let moves = [];
  if (improve) {
    // Proposed jobs may move freely, except off the customer's preferred cleaner.
    const movable = new Set([...origin.keys(), ...assignments.map((a) => a.bookingId)]);
    const keepWith = new Map();
    for (const job of jobs) if (job.preferredCleanerId) keepWith.set(job.id, job.preferredCleanerId);
    for (const c of cleaners) for (const st of c.stops) if (st.movable && st.preferredCleanerId) keepWith.set(st.id, st.preferredCleanerId);
    const result = improveRoutes(state, { movable, keepWith, isAvailable, leg });
    improvedMeters = Math.round(result.improvedMeters);

    // Where each proposed job ended up, and which already-assigned jobs changed hands.
    const owner = new Map();
    for (const c of state) for (const st of c.stops) owner.set(st.id, c.id);
    for (const a of assignments) {
      const now = owner.get(a.bookingId);
      if (now !== a.cleanerId) {
        a.cleanerId = now;
        a.optimised = true;
      }
    }
    moves = [...origin.entries()]
      .filter(([id, from]) => owner.get(id) !== from)
      .map(([id, from]) => ({ bookingId: id, fromCleanerId: from, toCleanerId: owner.get(id), savedMeters: Math.round(result.gainByStop.get(id) || 0) }));
  }

  const routes = state.map((c) => ({ cleanerId: c.id, stops: c.stops.length, meters: routeMeters(c.stops, leg) }));
  return { assignments, moves, unassigned, routes, improvedMeters, totalMeters: routes.reduce((a, r) => a + r.meters, 0) };
}

/** Compares the cheapest plan with simply giving each job to the first cleaner who fits. */
function planWithSavings(cleaners, jobs, opts = {}) {
  const smart = planDay(cleaners, jobs, { improve: true, ...opts, strategy: 'cheapest' });
  const naive = planDay(cleaners, jobs, { ...opts, improve: false, strategy: 'first' });
  return { ...smart, naiveMeters: naive.totalMeters, savedMeters: Math.max(0, naive.totalMeters - smart.totalMeters) };
}

module.exports = { planDay, planWithSavings, improveRoutes, insertionCost, routeMeters, legMeters, legBetween, estimateMeters, driveSeconds };
