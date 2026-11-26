jest.mock('../src/config/database.js', () => ({
  booking: { findFirst: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  serviceAddOn: { findMany: jest.fn() },
  bookingAssignment: { findFirst: jest.fn() },
}));
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/modules/notifications/notifications.service', () => ({ notifyExtrasAdded: jest.fn() }));

const prisma = require('../src/config/database.js');
const notifications = require('../src/modules/notifications/notifications.service');
const { planExtras, availableExtras } = require('../src/lib/bookingExtras');
const bookings = require('../src/modules/bookings/bookings.service');

const windows = { id: 'w', name: 'Windows', priceCents: 2500, extraMinutes: 30, maxQuantity: 1, isActive: true };
const oven = { id: 'o', name: 'Oven', priceCents: 1500, extraMinutes: 20, maxQuantity: 3, isActive: true };
const off = { id: 'x', name: 'Old', priceCents: 100, extraMinutes: 0, maxQuantity: 1, isActive: false };

const booking = (over = {}) => ({
  id: 'b1', businessId: 'biz', customerId: 'c1', serviceId: 's1', status: 'CONFIRMED',
  quotedPriceCents: 10000, paymentStatus: 'UNPAID', amountPaidCents: null, giftCardAppliedCents: 0,
  scheduledStart: new Date('2027-01-10T09:00:00Z'), scheduledEnd: new Date('2027-01-10T12:00:00Z'),
  addOns: [{ id: 'o', name: 'Oven', priceCents: 1500, extraMinutes: 20, quantity: 1 }],
  assignments: [], ...over,
});

describe('planExtras', () => {
  test('prices and merges new and existing extras', () => {
    const p = planExtras(booking(), [windows, oven], { w: 1, o: 1 });
    expect(p.addedCents).toBe(4000);
    expect(p.addedMinutes).toBe(50);
    expect(p.addOns.find((a) => a.id === 'o').quantity).toBe(2);
    expect(p.addOns.find((a) => a.id === 'w').quantity).toBe(1);
  });
  test('rejects over the maximum, inactive, foreign and empty requests', () => {
    expect(() => planExtras(booking(), [oven], { o: 3 })).toThrow(/at most 2 more/);
    expect(() => planExtras(booking(), [off], { x: 1 })).toThrow(/not available/);
    expect(() => planExtras(booking(), [windows], { zzz: 1 })).toThrow(/not available/);
    expect(() => planExtras(booking(), [windows], {})).toThrow(/at least one/);
    expect(() => planExtras(booking(), [windows], { w: 0, o: -2 })).toThrow(/at least one/);
  });
  test('only before the job starts', () => {
    for (const status of ['IN_PROGRESS', 'COMPLETED', 'CANCELLED']) {
      expect(() => planExtras(booking({ status }), [windows], { w: 1 })).toThrow(/before the job starts/);
    }
  });
  test('availableExtras hides inactive and fully booked extras', () => {
    const list = availableExtras(booking({ addOns: [{ id: 'w', quantity: 1 }] }), [windows, oven, off]);
    expect(list.map((a) => a.id)).toEqual(['o']);
    expect(list[0].canAdd).toBe(3);
  });
});

describe('bookings.service.addExtras', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.serviceAddOn.findMany.mockResolvedValue([windows, oven]);
    prisma.booking.updateMany.mockResolvedValue({ count: 1 });
    prisma.booking.findUnique.mockImplementation(async () => ({ ...current, ...applied }));
    prisma.bookingAssignment.findFirst.mockResolvedValue(null);
  });
  let current;
  let applied;
  const setup = (b) => {
    current = b;
    applied = {};
    prisma.booking.findFirst.mockImplementation(async ({ where }) => (where.id === 'b1' ? current : null));
    prisma.booking.updateMany.mockImplementation(async ({ data }) => { applied = data; return { count: 1 }; });
  };

  test('raises price, extends the end and notifies', async () => {
    setup(booking());
    const out = await bookings.addExtras('biz', 'b1', 'u1', { w: 1 });
    expect(applied.quotedPriceCents).toBe(12500);
    expect(new Date(applied.scheduledEnd).toISOString()).toBe('2027-01-10T12:30:00.000Z');
    expect(out.amountDueCents).toBe(12500);
    expect(notifications.notifyExtrasAdded).toHaveBeenCalled();
  });

  test('an already paid booking becomes PARTIAL with only the extras owing', async () => {
    setup(booking({ paymentStatus: 'PAID', amountPaidCents: 10000 }));
    const out = await bookings.addExtras('biz', 'b1', 'u1', { w: 1 });
    expect(applied.paymentStatus).toBe('PARTIAL');
    expect(out.amountDueCents).toBe(2500);
  });

  test('legacy PAID row without amountPaidCents is frozen so the extras are not counted as paid', async () => {
    setup(booking({ paymentStatus: 'PAID', amountPaidCents: null }));
    const out = await bookings.addExtras('biz', 'b1', 'u1', { w: 1 });
    expect(applied.amountPaidCents).toBe(10000);
    expect(out.amountDueCents).toBe(2500);
  });

  test('refuses when the assigned cleaner is busy after the job', async () => {
    setup(booking({ assignments: [{ cleanerId: 'cl1' }] }));
    prisma.bookingAssignment.findFirst.mockResolvedValue({ id: 'other' });
    await expect(bookings.addExtras('biz', 'b1', 'u1', { w: 1 })).rejects.toMatchObject({ status: 409 });
    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
  });

  test('an extra with no extra time does not need the cleaner to be free', async () => {
    prisma.serviceAddOn.findMany.mockResolvedValue([{ ...windows, extraMinutes: 0 }]);
    setup(booking({ assignments: [{ cleanerId: 'cl1' }] }));
    prisma.bookingAssignment.findFirst.mockResolvedValue({ id: 'other' });
    await bookings.addExtras('biz', 'b1', 'u1', { w: 1 });
    expect(prisma.bookingAssignment.findFirst).not.toHaveBeenCalled();
    expect(applied.quotedPriceCents).toBe(12500);
  });

  test('customers cannot add extras too close to the start', async () => {
    setup(booking({ scheduledStart: new Date(Date.now() + 60 * 60 * 1000), scheduledEnd: new Date(Date.now() + 4 * 60 * 60 * 1000) }));
    await expect(bookings.addExtras('biz', 'b1', null, { w: 1 }, { minLeadMs: 3 * 60 * 60 * 1000 })).rejects.toMatchObject({ status: 422 });
  });

  test('a concurrent change is detected', async () => {
    setup(booking());
    prisma.booking.updateMany.mockResolvedValue({ count: 0 });
    await expect(bookings.addExtras('biz', 'b1', 'u1', { w: 1 })).rejects.toMatchObject({ status: 409 });
  });
});
