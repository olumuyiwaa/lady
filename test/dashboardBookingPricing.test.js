jest.mock('../src/config/database.js', () => ({
  service: { findFirst: jest.fn() },
  customer: { findFirst: jest.fn() },
  business: { findUnique: jest.fn() },
  propertyField: { findMany: jest.fn() },
  booking: { create: jest.fn(), findFirst: jest.fn() },
  coupon: { findFirst: jest.fn() },
  businessPricing: { findUnique: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/modules/notifications/notifications.service', () => ({
  notifyBookingCreated: jest.fn(), sendCustomerBookingConfirmation: jest.fn(),
}));

const prisma = require('../src/config/database.js');
const service = require('../src/modules/bookings/bookings.service');

const svc = {
  id: 's1', businessId: 'b1', pricingModel: 'FLAT', basePriceCents: 10000, estimatedMinutes: 120, vatRateBps: null,
  addOns: [{ id: 'a1', name: 'Oven', priceCents: 2500, extraMinutes: 15, maxQuantity: 3 }],
};
const toilets = { id: 'f1', label: 'Toilets', type: 'COUNT', unitPriceCents: 500, unitMinutes: 5, minValue: 0, maxValue: 5, defaultValue: 1, required: true, serviceIds: [], sortOrder: 0, isActive: true };

beforeEach(() => {
  jest.clearAllMocks();
  prisma.service.findFirst.mockResolvedValue(svc);
  prisma.propertyField.findMany.mockResolvedValue([toilets]);
  prisma.business.findUnique.mockResolvedValue({ vatRateBps: 900, vatRateBusinessBps: 1200 });
  prisma.customer.findFirst.mockResolvedValue({ id: 'c1', companyName: null });
  prisma.booking.findFirst.mockResolvedValue(null);
  prisma.booking.create.mockImplementation(({ data }) => Promise.resolve({ id: 'bk1', ...data }));
});

describe('dashboard booking pricing', () => {
  test('quote prices add-on quantity and property answers, and reports BTW for a home', async () => {
    const q = await service.quoteBooking('b1', { serviceId: 's1', customerId: 'c1', addOnQuantities: { a1: 2 }, property: { f1: 3 } });
    expect(q.priceCents).toBe(10000 + 2 * 2500 + 3 * 500);
    expect(q.tax).toMatchObject({ vatRateBps: 900, pricesIncludeVat: true });
    expect(q.addOns).toEqual([expect.objectContaining({ id: 'a1', quantity: 2 })]);
  });

  test('a company customer is reported at the business rate', async () => {
    prisma.customer.findFirst.mockResolvedValue({ id: 'c1', companyName: 'Acme BV' });
    const q = await service.quoteBooking('b1', { serviceId: 's1', customerId: 'c1', property: { f1: 1 } });
    expect(q.tax.vatRateBps).toBe(1200);
  });

  test('createBooking stores the same price plus the add-on and property snapshots', async () => {
    const b = await service.createBooking('b1', 'u1', {
      customerId: 'c1', serviceId: 's1', addressLine1: 'Dam 1', city: 'Amsterdam', state: 'NH', postalCode: '1012AB',
      scheduledStart: '2027-01-12T09:00:00.000Z', rooms: 2, bathrooms: 1, addOnQuantities: { a1: 2 }, property: { f1: 3 },
    });
    const data = prisma.booking.create.mock.calls[0][0].data;
    expect(data.quotedPriceCents).toBe(10000 + 5000 + 1500);
    expect(data.addOns).toEqual([expect.objectContaining({ id: 'a1', quantity: 2 })]);
    expect(data.homeDetails).toMatchObject({ rooms: 2, bathrooms: 1, property: [expect.objectContaining({ fieldId: 'f1', value: 3 })] });
    expect(data.postalCode).toBe('1012AB');
    expect(b.id).toBe('bk1');
  });

  test('a bad property answer is rejected, not silently priced', async () => {
    await expect(service.quoteBooking('b1', { serviceId: 's1', property: { f1: 99 } })).rejects.toMatchObject({ status: 422 });
  });
});
