const { planDay, planWithSavings, routeMeters } = require('../src/lib/dayPlanner');

const T = (h, m = 0) => new Date(Date.UTC(2026, 10, 9, h, m));
const CENTRAL = { lat: 52.3791, lng: 4.9003 }; // north
const ZUID = { lat: 52.3389, lng: 4.8729 };    // south, ~5 km away
const stop = (id, sh, eh, p, extra = {}) => ({ id, start: T(sh), end: T(eh), ...p, ...extra });

describe('improvement stage: moving already-assigned jobs (re-balance)', () => {
  test('a job sitting with the far cleaner moves to the one next door', () => {
    const cleaners = [
      { id: 'north', stops: [stop('n0', 8, 10, CENTRAL)] },
      { id: 'south', stops: [stop('s0', 8, 10, ZUID), stop('mis', 12, 14, CENTRAL, { movable: true })] },
    ];
    const before = planDay(cleaners, [], { improve: false });
    const plan = planDay(cleaners, [], { improve: true });
    expect(plan.moves).toEqual([expect.objectContaining({ bookingId: 'mis', fromCleanerId: 'south', toCleanerId: 'north' })]);
    expect(plan.totalMeters).toBeLessThan(before.totalMeters);
    expect(plan.improvedMeters).toBeGreaterThan(5000);
  });

  test('two jobs on the wrong cleaners are swapped', () => {
    const cleaners = [
      { id: 'north', stops: [stop('n0', 8, 10, CENTRAL), stop('x', 12, 14, ZUID, { movable: true })] },
      { id: 'south', stops: [stop('s0', 8, 10, ZUID), stop('y', 12, 14, CENTRAL, { movable: true })] },
    ];
    const plan = planDay(cleaners, [], { improve: true });
    expect(plan.moves.map((m) => m.bookingId).sort()).toEqual(['x', 'y']);
    expect(plan.moves.find((m) => m.bookingId === 'x').toCleanerId).toBe('south');
    expect(plan.moves.find((m) => m.bookingId === 'y').toCleanerId).toBe('north');
  });

  test('jobs not marked movable never change hands', () => {
    const cleaners = [
      { id: 'north', stops: [stop('n0', 8, 10, CENTRAL)] },
      { id: 'south', stops: [stop('s0', 8, 10, ZUID), stop('fixed', 12, 14, CENTRAL)] },
    ];
    const plan = planDay(cleaners, [], { improve: true });
    expect(plan.moves).toEqual([]);
  });

  test("a job stays with the customer's preferred cleaner even if another is closer", () => {
    const cleaners = [
      { id: 'north', stops: [stop('n0', 8, 10, CENTRAL)] },
      { id: 'south', stops: [stop('s0', 8, 10, ZUID), stop('fav', 12, 14, CENTRAL, { movable: true, preferredCleanerId: 'south' })] },
    ];
    expect(planDay(cleaners, [], { improve: true }).moves).toEqual([]);
  });

  test('never moves a job to a cleaner who is unavailable or cannot reach it in time', () => {
    const cleaners = [
      { id: 'north', stops: [stop('n0', 8, 10, CENTRAL)] },
      { id: 'south', stops: [stop('s0', 8, 10, ZUID), stop('mis', 12, 14, CENTRAL, { movable: true })] },
    ];
    expect(planDay(cleaners, [], { improve: true, isAvailable: (c) => c !== 'north' }).moves).toEqual([]);
    // north is busy until 11:55 across town: five minutes is not enough to drive 5 km
    const tight = [
      { id: 'north', stops: [stop('n0', 9, 11, CENTRAL), stop('n1', 11, 12, ZUID)] },
      { id: 'south', stops: [stop('s0', 8, 10, ZUID), stop('mis', 12, 14, CENTRAL, { movable: true })] },
    ];
    tight[0].stops[1] = { ...tight[0].stops[1], end: T(11, 58) };
    expect(planDay(tight, [], { improve: true }).moves).toEqual([]);
  });

  test('a tiny saving is not worth changing the cleaner', () => {
    const near = { lat: 52.3792, lng: 4.9004 };
    const cleaners = [
      { id: 'a', stops: [stop('a0', 8, 10, CENTRAL)] },
      { id: 'b', stops: [stop('b0', 8, 10, near), stop('j', 12, 14, CENTRAL, { movable: true })] },
    ];
    expect(planDay(cleaners, [], { improve: true }).moves).toEqual([]);
  });
});

describe('improvement stage: proposed jobs and preferences', () => {
  test('the customer\'s preferred cleaner gets the job when it fits, even if not the cheapest', () => {
    const cleaners = [
      { id: 'north', stops: [stop('n0', 8, 10, CENTRAL)] },
      { id: 'south', stops: [stop('s0', 8, 10, ZUID)] },
    ];
    const job = stop('j', 12, 14, CENTRAL, { preferredCleanerId: 'south' });
    const plan = planWithSavings(cleaners, [job]);
    expect(plan.assignments[0]).toMatchObject({ cleanerId: 'south', preferred: true });
  });

  test('falls back to the cheapest cleaner when the preferred one cannot take the job', () => {
    const cleaners = [
      { id: 'north', stops: [stop('n0', 8, 10, CENTRAL)] },
      { id: 'south', stops: [stop('s0', 11, 15, ZUID)] },
    ];
    const job = stop('j', 12, 14, CENTRAL, { preferredCleanerId: 'south' });
    expect(planWithSavings(cleaners, [job]).assignments[0].cleanerId).toBe('north');
  });
});

describe('improvement never makes a plan worse', () => {
  // Deterministic pseudo-random days: the improved plan must never drive more than the greedy one,
  // never leave a job unplaced that greedy placed, and keep every stop on exactly one cleaner.
  const rng = (seed) => () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  test.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])('seed %i', (seed) => {
    const r = rng(seed);
    const point = () => ({ lat: 52.30 + r() * 0.12, lng: 4.80 + r() * 0.2 });
    const cleaners = Array.from({ length: 4 }, (_, i) => ({
      id: `c${i}`,
      stops: [stop(`e${i}`, 8, 9, point(), { movable: r() > 0.3 })],
    }));
    const jobs = Array.from({ length: 10 }, (_, i) => stop(`j${i}`, 9 + (i % 7) * 1.5 | 0, 10 + (i % 7) * 1.5 | 0, point()));
    const greedy = planDay(cleaners, jobs, { improve: false });
    const better = planDay(cleaners, jobs, { improve: true });
    expect(better.totalMeters).toBeLessThanOrEqual(greedy.totalMeters);
    expect(better.unassigned.length).toBe(greedy.unassigned.length);
    const ids = better.routes.reduce((n, x) => n + x.stops, 0);
    expect(ids).toBe(cleaners.length + better.assignments.length);
  });
});
