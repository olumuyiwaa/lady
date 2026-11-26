/**
 * "Plan the day": proposes who should take each still-unassigned job on a date
 * so total driving is as low as possible, then applies the plan on request.
 * See lib/dayPlanner.js for the method. Nothing is changed until /apply.
 *
 * With `rebalance`, jobs that already have a cleaner may also change hands when
 * that shortens driving: only a single-cleaner job that has not started, is not
 * about to start, and is not with the customer's preferred cleaner. Moves are
 * proposed like assignments and only applied on request.
 *
 * Driving between stops uses real road distance and time (Google Distance
 * Matrix, cached) when GOOGLE_DISTANCE_MATRIX_API_KEY is set; any leg it cannot
 * route is estimated. `routing` in the result says which: 'road', 'partial'
 * or 'estimate'.
 */
const prisma = require('../../config/database');
const { planWithSavings } = require('../../lib/dayPlanner');
const { zonedWallTimeToUtc } = require('../../utils/timezone');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const km = (m) => Math.round(m / 100) / 10;
const name = (u) => [u?.firstName, u?.lastName].filter(Boolean).join(' ') || null;
const asStop = (b) => ({ id: b.id, start: b.scheduledStart, end: b.scheduledEnd, lat: b.latitude, lng: b.longitude });

// A job starting sooner than this is left alone: the cleaner and customer already count on it.
const REBALANCE_MIN_NOTICE_MS = 3 * 60 * 60 * 1000;
const MOVABLE_STATUSES = ['CONFIRMED', 'ASSIGNED'];

/** Whether an already-assigned job may be offered to another cleaner. */
function isMovable(assignment, now = Date.now()) {
  const b = assignment.booking;
  if (!b || !MOVABLE_STATUSES.includes(b.status)) return false;
  if ((b.assignments || []).length !== 1) return false; // teams stay as planned
  if (assignment.checkedInAt || assignment.isTeamLead) return false;
  if (new Date(b.scheduledStart).getTime() - now < REBALANCE_MIN_NOTICE_MS) return false;
  // The customer's own cleaner is not swapped for a shorter drive.
  if (b.customer?.preferredCleanerId && b.customer.preferredCleanerId === assignment.cleanerId) return false;
  return true;
}

async function planForDate(businessId, dateStr, { rebalance = false } = {}) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) throw httpError(422, 'date must be a valid YYYY-MM-DD');
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];

  const business = await prisma.business.findUnique({ where: { id: businessId }, select: { timezone: true } });
  const tz = business?.timezone || 'Europe/Amsterdam';
  const start = zonedWallTimeToUtc(y, mo, d, 0, 0, tz);
  const end = zonedWallTimeToUtc(y, mo, d + 1, 0, 0, tz);

  const [jobs, cleaners] = await Promise.all([
    prisma.booking.findMany({
      where: {
        businessId,
        status: { notIn: ['CANCELLED', 'COMPLETED', 'IN_PROGRESS'] },
        assignments: { none: {} },
        scheduledStart: { gte: start, lt: end },
      },
      include: { customer: { select: { firstName: true, lastName: true } } },
      orderBy: { scheduledStart: 'asc' },
      take: 200,
    }),
    prisma.cleanerProfile.findMany({ where: { businessId, status: 'ACTIVE' }, include: { user: { select: { firstName: true, lastName: true } } } }),
  ]);
  const empty = { date: dateStr, jobs: 0, rebalance, routing: 'estimate', assignments: [], moves: [], unassigned: [], totalKm: 0, naiveKm: 0, savedKm: 0 };
  if (jobs.length === 0 && !rebalance) return empty;

  const existing = await prisma.bookingAssignment.findMany({
    where: { cleanerId: { in: cleaners.map((c) => c.id) }, booking: { businessId, status: { not: 'CANCELLED' }, scheduledStart: { gte: start, lt: end } } },
    include: { booking: { include: { assignments: { select: { id: true } }, customer: { select: { firstName: true, lastName: true, preferredCleanerId: true } } } } },
  });
  const stopsBy = new Map(cleaners.map((c) => [c.id, []]));
  const movableJobs = [];
  const now = Date.now();
  for (const a of existing) {
    const movable = rebalance && isMovable(a, now);
    if (movable) movableJobs.push(a.booking);
    stopsBy.get(a.cleanerId)?.push({ ...asStop(a.booking), movable });
  }
  if (jobs.length === 0 && movableJobs.length === 0) return empty;

  // Working hours, time off and overlaps are the scheduler's job; the planner only
  // chooses among cleaners it says can take the visit.
  const scheduler = require('../../lib/scheduler');
  const availability = new Map();
  for (const j of [...jobs, ...movableJobs]) {
    const free = await scheduler.findAvailableCleaners(businessId, j.scheduledStart, j.scheduledEnd, { maxDistanceMeters: 60000 });
    availability.set(j.id, new Set(free.map((c) => (c.cleaner || c).id)));
  }

  // One batched lookup of every drive between the day's stops, then the planner
  // reads it synchronously. A routing failure only means estimates.
  const allStops = [...jobs.map(asStop), ...[...stopsBy.values()].flat()];
  let matrix = { get: () => null, routed: 0 };
  try {
    matrix = await require('../../lib/distance').legMatrix(allStops);
  } catch (e) {
    /* estimate instead */
  }
  const located = new Set(allStops.filter((s) => s.lat != null && s.lng != null).map((s) => `${s.lat},${s.lng}`)).size;
  const pairs = located * (located - 1);
  const routing = matrix.routed === 0 ? 'estimate' : matrix.routed >= pairs ? 'road' : 'partial';

  const plan = planWithSavings(
    cleaners.map((c) => ({ id: c.id, stops: stopsBy.get(c.id) })),
    jobs.map((j) => ({ ...asStop(j), preferredCleanerId: j.customer?.preferredCleanerId || undefined })),
    { isAvailable: (cleanerId, jobId) => availability.get(jobId)?.has(cleanerId), leg: matrix.get }
  );

  const jobMap = new Map([...jobs, ...movableJobs].map((j) => [j.id, j]));
  const cleanerMap = new Map(cleaners.map((c) => [c.id, c]));
  const label = (j) => ({
    customerName: name(j.customer),
    address: [j.addressLine1, j.city].filter(Boolean).join(', '),
    scheduledStart: j.scheduledStart,
    scheduledEnd: j.scheduledEnd,
  });
  return {
    date: dateStr,
    jobs: jobs.length,
    rebalance,
    routing,
    moves: (plan.moves || []).map((m) => ({
      ...m,
      savedKm: km(m.savedMeters),
      fromCleanerName: name(cleanerMap.get(m.fromCleanerId)?.user),
      toCleanerName: name(cleanerMap.get(m.toCleanerId)?.user),
      ...label(jobMap.get(m.bookingId)),
    })),
    assignments: plan.assignments.map((a) => ({
      bookingId: a.bookingId,
      cleanerId: a.cleanerId,
      cleanerName: name(cleanerMap.get(a.cleanerId)?.user),
      addedKm: km(a.addedMeters),
      approximate: a.approximate,
      alternatives: a.alternatives,
      preferred: !!a.preferred,
      ...label(jobMap.get(a.bookingId)),
    })),
    unassigned: plan.unassigned.map((u) => ({ ...u, ...label(jobMap.get(u.bookingId)) })),
    totalKm: km(plan.totalMeters),
    naiveKm: km(plan.naiveMeters),
    savedKm: km(plan.savedMeters),
  };
}

/**
 * Hands an already-assigned job to another cleaner. The old assignment is only
 * removed when the job is still the single, unstarted one the plan was made for,
 * and it is put back if the new cleaner cannot take it after all.
 */
async function moveAssignment(businessId, { bookingId, fromCleanerId, toCleanerId }, actorUserId) {
  const { createAssignment, deleteAssignment } = require('./dispatch.service');
  const current = await prisma.bookingAssignment.findMany({ where: { bookingId, booking: { businessId } } });
  if (current.length !== 1 || current[0].cleanerId !== fromCleanerId) throw httpError(409, 'The job was reassigned since this plan was made');
  if (current[0].checkedInAt) throw httpError(409, 'The cleaner has already started this job');
  await deleteAssignment(businessId, current[0].id);
  try {
    await createAssignment(businessId, bookingId, toCleanerId, actorUserId);
  } catch (e) {
    try {
      await createAssignment(businessId, bookingId, fromCleanerId, actorUserId);
    } catch (restoreErr) {
      require('../../config/logger').error('could not restore assignment after a failed move', { bookingId, error: restoreErr.message });
    }
    throw e;
  }
}

/**
 * Applies proposed assignments, then proposed moves, one by one; each is
 * validated by createAssignment (conflicts, status).
 */
async function applyPlan(businessId, assignments = [], actorUserId, moves = []) {
  assignments = Array.isArray(assignments) ? assignments : [];
  moves = Array.isArray(moves) ? moves : [];
  if (assignments.length + moves.length === 0) throw httpError(422, 'Nothing to apply');
  if (assignments.length > 200 || moves.length > 200) throw httpError(422, 'Too many assignments');
  const { createAssignment } = require('./dispatch.service');
  const results = [];
  for (const a of assignments) {
    try {
      await createAssignment(businessId, a.bookingId, a.cleanerId, actorUserId);
      results.push({ bookingId: a.bookingId, ok: true });
    } catch (e) {
      results.push({ bookingId: a.bookingId, ok: false, error: e.message });
    }
  }
  for (const m of moves) {
    try {
      await moveAssignment(businessId, m, actorUserId);
      results.push({ bookingId: m.bookingId, ok: true, moved: true });
    } catch (e) {
      results.push({ bookingId: m.bookingId, ok: false, moved: true, error: e.message });
    }
  }
  return { applied: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}

module.exports = { planForDate, applyPlan, isMovable };
