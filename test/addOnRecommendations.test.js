const { rankAddOns, tally } = require('../src/lib/addOnRecommendations');

const addOns = [
  { id: 'oven', name: 'Inside oven', sortOrder: 2 },
  { id: 'fridge', name: 'Inside fridge', sortOrder: 1 },
  { id: 'windows', name: 'Windows', sortOrder: 3 },
  { id: 'balcony', name: 'Balcony', sortOrder: 4 },
];
const snap = (...ids) => ({ addOns: ids.map((id) => ({ id, quantity: 1 })) });
const repeat = (n, v) => Array.from({ length: n }, () => v);

describe('tally', () => {
  test('counts extras and pairs, once per booking, ignoring junk snapshots', () => {
    const t = tally([snap('oven', 'fridge'), snap('oven'), { addOns: null }, { addOns: [{ id: 'oven' }, { id: 'oven' }] }, { addOns: [null, {}] }]);
    expect(t.bookings).toBe(5);
    expect(t.counts).toEqual({ oven: 3, fridge: 1 });
    expect(t.pairs).toEqual({ 'oven|fridge': 1, 'fridge|oven': 1 });
  });
});

describe('rankAddOns', () => {
  test('a new business gets only what it pinned, nothing invented', () => {
    expect(rankAddOns({ addOns, stats: tally([]) })).toEqual([]);
    const r = rankAddOns({ addOns: addOns.map((a) => (a.id === 'windows' ? { ...a, featured: true } : a)), stats: tally([]) });
    expect(r).toEqual([{ addOnId: 'windows', score: 0.25, reasons: [{ code: 'FEATURED' }] }]);
  });

  test('too little history is not shown as a percentage', () => {
    const stats = tally([...repeat(4, snap('oven')), ...repeat(3, snap())]); // 7 bookings
    expect(rankAddOns({ addOns, stats })).toEqual([]);
  });

  test('ranks by how many customers add it, with the share as the reason', () => {
    const stats = tally([...repeat(6, snap('oven')), ...repeat(3, snap('fridge')), ...repeat(1, snap('windows')), ...repeat(10, snap())]); // 20 bookings
    const r = rankAddOns({ addOns, stats });
    expect(r.map((x) => x.addOnId)).toEqual(['oven', 'fridge']); // windows at 5% is noise
    expect(r[0].reasons).toEqual([{ code: 'POPULAR', percent: 30 }]);
  });

  test('what goes with the chosen extra beats what is merely popular', () => {
    // 10 customers took the oven; 8 of them also took windows. Fridge is popular overall but never with the oven.
    const stats = tally([...repeat(8, snap('oven', 'windows')), ...repeat(2, snap('oven')), ...repeat(9, snap('fridge')), ...repeat(1, snap())]);
    const r = rankAddOns({ addOns, selectedIds: ['oven'], stats });
    expect(r[0].addOnId).toBe('windows');
    expect(r[0].reasons[0]).toMatchObject({ code: 'OFTEN_WITH', percent: 80, withAddOnId: 'oven', withName: 'Inside oven' });
  });

  test('never suggests what is already chosen or hidden', () => {
    const stats = tally([...repeat(10, snap('oven', 'fridge'))]);
    const hidden = addOns.map((a) => (a.id === 'fridge' ? { ...a, isActive: false } : a));
    expect(rankAddOns({ addOns: hidden, selectedIds: ['oven'], stats })).toEqual([]);
    expect(rankAddOns({ addOns, selectedIds: ['oven', 'fridge'], stats })).toEqual([]);
  });

  test('a pinned extra rises above an equally popular one, and limit is respected', () => {
    const stats = tally([...repeat(5, snap('oven')), ...repeat(5, snap('fridge')), ...repeat(5, snap())]);
    const pinned = addOns.map((a) => (a.id === 'oven' ? { ...a, featured: true } : a));
    expect(rankAddOns({ addOns: pinned, stats })[0].addOnId).toBe('oven');
    expect(rankAddOns({ addOns: pinned, stats, limit: 1 })).toHaveLength(1);
    expect(rankAddOns({ addOns: pinned, stats, limit: 0 })).toEqual([]);
  });

  test('ties fall back to the business order', () => {
    const stats = tally([...repeat(5, snap('oven')), ...repeat(5, snap('fridge')), ...repeat(5, snap())]);
    expect(rankAddOns({ addOns, stats }).map((x) => x.addOnId)).toEqual(['fridge', 'oven']);
  });
});

describe('widget.addOnRecommendations', () => {
  jest.resetModules();
  const prisma = {
    service: { findFirst: jest.fn() },
    booking: { findMany: jest.fn() },
  };
  let widget;
  beforeAll(() => {
    jest.doMock('../src/config/database', () => prisma);
    jest.doMock('../src/lib/cache', () => ({ get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue(true) }));
    widget = require('../src/modules/widget/widget.service');
  });

  test('uses only this business\'s recent, non-cancelled bookings of the service, and only active extras', async () => {
    prisma.service.findFirst.mockResolvedValue({ id: 's1', addOns: addOns.slice(0, 2) });
    prisma.booking.findMany.mockResolvedValue([...repeat(6, snap('oven')), ...repeat(6, snap())]);
    const r = await widget.addOnRecommendations('biz1', { serviceId: 's1', addOnIds: '' });
    expect(r.recommendations[0]).toMatchObject({ addOnId: 'oven' });
    expect(prisma.service.findFirst.mock.calls[0][0].include.addOns.where).toEqual({ isActive: true });
    const where = prisma.booking.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ businessId: 'biz1', serviceId: 's1', status: { not: 'CANCELLED' } });
    expect(where.createdAt.gte).toBeInstanceOf(Date);
  });

  test('a service with no extras costs no booking query; an unknown service is a 404', async () => {
    prisma.booking.findMany.mockClear();
    prisma.service.findFirst.mockResolvedValue({ id: 's1', addOns: [] });
    expect(await widget.addOnRecommendations('biz1', { serviceId: 's1' })).toEqual({ recommendations: [] });
    expect(prisma.booking.findMany).not.toHaveBeenCalled();
    prisma.service.findFirst.mockResolvedValue(null);
    await expect(widget.addOnRecommendations('biz1', { serviceId: 'nope' })).rejects.toMatchObject({ status: 404 });
    await expect(widget.addOnRecommendations('biz1', {})).rejects.toMatchObject({ status: 422 });
  });
});
