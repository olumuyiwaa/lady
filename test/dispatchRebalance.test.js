jest.mock('../src/config/database', () => ({
  business: { findUnique: jest.fn() },
  booking: { findMany: jest.fn() },
  cleanerProfile: { findMany: jest.fn() },
  bookingAssignment: { findMany: jest.fn() },
}));
const mockCreate = jest.fn();
const mockDelete = jest.fn();
jest.mock('../src/modules/dispatch/dispatch.service', () => ({
  createAssignment: (...a) => mockCreate(...a),
  deleteAssignment: (...a) => mockDelete(...a),
}));
const mockFree = jest.fn();
jest.mock('../src/lib/scheduler', () => ({ findAvailableCleaners: (...a) => mockFree(...a) }));
jest.mock('../src/lib/distance', () => ({ legMatrix: jest.fn().mockResolvedValue({ get: () => null, routed: 0 }) }));
const prisma = require('../src/config/database');
const { planForDate, applyPlan, isMovable } = require('../src/modules/dispatch/dispatch.plan');

const NOW = Date.UTC(2026, 10, 9, 0, 0); // midnight: every job that day has plenty of notice
const T = (h) => new Date(Date.UTC(2026, 10, 9, h - 1));
const NORTH = [52.3791, 4.9003];
const SOUTH = [52.3389, 4.8729];
const booking = (id, sh, eh, [lat, lng], over = {}) => ({
  id, status: 'ASSIGNED', scheduledStart: T(sh), scheduledEnd: T(eh), latitude: lat, longitude: lng,
  addressLine1: 'Dam 1', city: 'Amsterdam', assignments: [{ id: `as-${id}` }],
  customer: { firstName: 'Ann', lastName: 'B', preferredCleanerId: null }, ...over,
});
const cleaner = (id) => ({ id, user: { firstName: id, lastName: '' } });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  prisma.business.findUnique.mockResolvedValue({ timezone: 'Europe/Amsterdam' });
  prisma.cleanerProfile.findMany.mockResolvedValue([cleaner('north'), cleaner('south')]);
  prisma.booking.findMany.mockResolvedValue([]); // nothing unassigned
  mockFree.mockResolvedValue([cleaner('north'), cleaner('south')]);
  prisma.bookingAssignment.findMany.mockResolvedValue([
    { cleanerId: 'north', booking: booking('n0', 8, 10, NORTH) },
    { cleanerId: 'south', booking: booking('s0', 8, 10, SOUTH) },
    { cleanerId: 'south', booking: booking('mis', 12, 14, NORTH) }, // a northern job with the southern cleaner
  ]);
});
afterEach(() => jest.restoreAllMocks());

describe('planForDate with rebalance', () => {
  test('is off by default: nothing already assigned is touched', async () => {
    const r = await planForDate('biz', '2026-11-09');
    expect(r.moves).toEqual([]);
    expect(r.jobs).toBe(0);
  });

  test('proposes handing a misplaced job to the closer cleaner, with names and the saving', async () => {
    const r = await planForDate('biz', '2026-11-09', { rebalance: true });
    expect(r.rebalance).toBe(true);
    expect(r.moves).toHaveLength(1);
    expect(r.moves[0]).toMatchObject({ bookingId: 'mis', fromCleanerId: 'south', toCleanerId: 'north', fromCleanerName: 'south', toCleanerName: 'north', customerName: 'Ann B' });
    expect(r.moves[0].savedKm).toBeGreaterThan(5);
    expect(r.savedKm).toBeGreaterThan(5);
  });

  test("leaves the customer's own cleaner, teams, started jobs and jobs about to start alone", async () => {
    // The morning jobs are under way, so only the afternoon job is a candidate.
    const rows = [
      { cleanerId: 'north', booking: booking('n0', 8, 10, NORTH, { status: 'IN_PROGRESS' }) },
      { cleanerId: 'south', booking: booking('s0', 8, 10, SOUTH, { status: 'IN_PROGRESS' }) },
    ];
    const base = { cleanerId: 'south' };
    const variants = {
      preferred: { ...base, booking: booking('mis', 12, 14, NORTH, { customer: { firstName: 'A', lastName: 'B', preferredCleanerId: 'south' } }) },
      team: { ...base, booking: booking('mis', 12, 14, NORTH, { assignments: [{ id: 1 }, { id: 2 }] }) },
      started: { ...base, checkedInAt: new Date(), booking: booking('mis', 12, 14, NORTH) },
      lead: { ...base, isTeamLead: true, booking: booking('mis', 12, 14, NORTH) },
      inProgress: { ...base, booking: booking('mis', 12, 14, NORTH, { status: 'IN_PROGRESS' }) },
      soon: { ...base, booking: booking('mis', 12, 14, NORTH) },
    };
    for (const [name, row] of Object.entries(variants)) {
      if (name === 'soon') Date.now.mockReturnValue(T(12).getTime() - 60 * 60 * 1000); // an hour away
      else Date.now.mockReturnValue(NOW);
      prisma.bookingAssignment.findMany.mockResolvedValue([...rows, row]);
      const r = await planForDate('biz', '2026-11-09', { rebalance: true });
      expect({ name, moves: r.moves.length }).toEqual({ name, moves: 0 });
    }
  });

  test('isMovable agrees', () => {
    expect(isMovable({ cleanerId: 'a', booking: booking('x', 12, 14, NORTH) }, NOW)).toBe(true);
    expect(isMovable({ cleanerId: 'a', booking: booking('x', 12, 14, NORTH, { status: 'REQUESTED' }) }, NOW)).toBe(false);
  });
});

describe('applyPlan with moves', () => {
  const move = { bookingId: 'mis', fromCleanerId: 'south', toCleanerId: 'north' };

  test('removes the old assignment, then creates the new one', async () => {
    prisma.bookingAssignment.findMany.mockResolvedValue([{ id: 'as1', cleanerId: 'south', checkedInAt: null }]);
    const r = await applyPlan('biz', [], 'u1', [move]);
    expect(mockDelete).toHaveBeenCalledWith('biz', 'as1');
    expect(mockCreate).toHaveBeenCalledWith('biz', 'mis', 'north', 'u1');
    expect(r).toMatchObject({ applied: 1, failed: 0 });
  });

  test('puts the old assignment back when the new cleaner cannot take the job', async () => {
    prisma.bookingAssignment.findMany.mockResolvedValue([{ id: 'as1', cleanerId: 'south', checkedInAt: null }]);
    mockCreate.mockRejectedValueOnce(new Error('Cleaner is busy')).mockResolvedValueOnce({});
    const r = await applyPlan('biz', [], 'u1', [move]);
    expect(mockCreate).toHaveBeenLastCalledWith('biz', 'mis', 'south', 'u1');
    expect(r.results[0]).toMatchObject({ ok: false, error: 'Cleaner is busy' });
  });

  test('refuses when the job changed since the plan was made', async () => {
    prisma.bookingAssignment.findMany.mockResolvedValue([{ id: 'as1', cleanerId: 'someone-else', checkedInAt: null }]);
    const r = await applyPlan('biz', [], 'u1', [move]);
    expect(mockDelete).not.toHaveBeenCalled();
    expect(r.results[0].ok).toBe(false);
  });

  test('refuses once the cleaner has started', async () => {
    prisma.bookingAssignment.findMany.mockResolvedValue([{ id: 'as1', cleanerId: 'south', checkedInAt: new Date() }]);
    expect((await applyPlan('biz', [], 'u1', [move])).failed).toBe(1);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  test('assignments alone still work, and nothing at all is rejected', async () => {
    expect((await applyPlan('biz', [{ bookingId: 'j', cleanerId: 'a' }], 'u')).applied).toBe(1);
    await expect(applyPlan('biz', [], 'u', [])).rejects.toMatchObject({ status: 422 });
  });
});
