jest.mock('../src/config/database.js', () => ({
  customer: { findFirst: jest.fn() },
  booking: { count: jest.fn(), findMany: jest.fn() },
  customerAddress: { findMany: jest.fn() },
  review: { findMany: jest.fn() },
  invoice: { findMany: jest.fn() },
  supportTicket: { findMany: jest.fn() },
  recurringSchedule: { findMany: jest.fn() },
  waitlistEntry: { findMany: jest.fn() },
  giftCard: { findMany: jest.fn() },
  companyMember: { findMany: jest.fn() },
  conversation: { findMany: jest.fn() },
  message: { findMany: jest.fn() },
  user: { findUnique: jest.fn() },
  business: { findUnique: jest.fn() },
}));
jest.mock('../src/lib/customerNotify', () => ({ notifyCustomer: jest.fn().mockResolvedValue({}) }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/modules/customers/customers.service', () => ({ anonymizeCustomer: jest.fn(), REDACTED: 'Verwijderd' }));
jest.mock('../src/modules/bookings/autoCharge', () => ({ removeSavedMethod: jest.fn(), hasSavedMethod: jest.fn(() => false) }));

const prisma = require('../src/config/database.js');
const customers = require('../src/modules/customers/customers.service');
const autoCharge = require('../src/modules/bookings/autoCharge');
const { audit } = require('../src/utils/audit');
const { notifyCustomer } = require('../src/lib/customerNotify');
const privacy = require('../src/modules/customerPortal/privacy.service');

const person = { id: 'c1', businessId: 'b1', firstName: 'Anna', lastName: 'Jansen', email: 'a@x.nl', phone: '+31612345678', companyName: null };

beforeEach(() => {
  jest.clearAllMocks();
  prisma.customer.findFirst.mockResolvedValue(person);
  prisma.booking.count.mockResolvedValue(0);
  for (const m of ['customerAddress', 'review', 'invoice', 'supportTicket', 'recurringSchedule', 'waitlistEntry', 'giftCard', 'companyMember', 'conversation', 'message', 'booking']) {
    prisma[m].findMany.mockResolvedValue([]);
  }
  prisma.user.findUnique.mockResolvedValue({ id: 'pu1' });
  prisma.business.findUnique.mockResolvedValue({ name: 'Tod Cleaning' });
});

describe('eraseMyAccount', () => {
  test('anonymises the customer, removes the saved method first and audits it', async () => {
    const out = await privacy.eraseMyAccount('b1', 'c1');
    expect(out).toEqual({ erased: true });
    expect(autoCharge.removeSavedMethod).toHaveBeenCalledWith('b1', 'c1');
    expect(customers.anonymizeCustomer).toHaveBeenCalledWith('b1', 'c1');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'CUSTOMER_SELF_ERASED', entityId: 'c1' }));
  });

  test('refuses while visits are coming up and changes nothing', async () => {
    prisma.booking.count.mockResolvedValue(2);
    await expect(privacy.eraseMyAccount('b1', 'c1')).rejects.toMatchObject({ status: 422, code: 'UPCOMING_BOOKINGS', upcoming: 2 });
    expect(customers.anonymizeCustomer).not.toHaveBeenCalled();
    expect(autoCharge.removeSavedMethod).not.toHaveBeenCalled();
  });

  test('company accounts are erased through the office', async () => {
    prisma.customer.findFirst.mockResolvedValue({ ...person, companyName: 'Acme BV' });
    await expect(privacy.eraseMyAccount('b1', 'c1')).rejects.toMatchObject({ status: 403 });
    expect(customers.anonymizeCustomer).not.toHaveBeenCalled();
  });

  test('still erases when Stripe cannot remove the saved method', async () => {
    autoCharge.removeSavedMethod.mockRejectedValue(new Error('stripe down'));
    await expect(privacy.eraseMyAccount('b1', 'c1')).resolves.toEqual({ erased: true });
    expect(customers.anonymizeCustomer).toHaveBeenCalled();
  });

  test('a second request on an erased account is a harmless no-op', async () => {
    prisma.customer.findFirst.mockResolvedValue({ ...person, firstName: 'Verwijderd', email: null });
    await expect(privacy.eraseMyAccount('b1', 'c1')).resolves.toMatchObject({ erased: true, alreadyErased: true });
    expect(customers.anonymizeCustomer).not.toHaveBeenCalled();
  });

  test('unknown customer is a 404', async () => {
    prisma.customer.findFirst.mockResolvedValue(null);
    await expect(privacy.eraseMyAccount('b1', 'nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('erasure confirmation email', () => {
  test('emails the address read before erasing, in their language, email only', async () => {
    prisma.customer.findFirst.mockResolvedValue({ ...person, language: 'en' });
    await privacy.eraseMyAccount('b1', 'c1');
    expect(notifyCustomer).toHaveBeenCalledWith(
      { email: 'a@x.nl', language: 'en' },
      'accountErased',
      { name: 'Anna', business: 'Tod Cleaning' },
      { phone: false }
    );
    // Sent after the erasure, not before.
    expect(customers.anonymizeCustomer.mock.invocationCallOrder[0]).toBeLessThan(notifyCustomer.mock.invocationCallOrder[0]);
  });

  test('a mail failure never undoes or fails the erasure', async () => {
    notifyCustomer.mockRejectedValueOnce(new Error('smtp down'));
    await expect(privacy.eraseMyAccount('b1', 'c1')).resolves.toEqual({ erased: true });
  });

  test('no email on file, nothing to send', async () => {
    prisma.customer.findFirst.mockResolvedValue({ ...person, email: null });
    await privacy.eraseMyAccount('b1', 'c1');
    expect(notifyCustomer).not.toHaveBeenCalled();
  });

  test('not sent when the erasure is refused', async () => {
    prisma.booking.count.mockResolvedValue(1);
    await expect(privacy.eraseMyAccount('b1', 'c1')).rejects.toMatchObject({ status: 422 });
    expect(notifyCustomer).not.toHaveBeenCalled();
  });
});

describe('exportMyData', () => {
  test('returns the profile, bookings, chat and invoices, and audits the export', async () => {
    prisma.booking.findMany.mockResolvedValue([
      { id: 'bk1', service: { name: 'Deep clean' }, status: 'COMPLETED', scheduledStart: new Date('2026-05-01T09:00:00Z'), scheduledEnd: new Date('2026-05-01T12:00:00Z'), addressLine1: 'Damrak 1', city: 'Amsterdam', postalCode: '1012AB', quotedPriceCents: 9000 },
    ]);
    prisma.conversation.findMany.mockResolvedValue([{ id: 'cv1', subjectId: 'bk1' }]);
    prisma.message.findMany.mockResolvedValue([
      { conversationId: 'cv1', senderUserId: 'pu1', body: 'Hello', createdAt: new Date('2026-05-01T08:00:00Z') },
      { conversationId: 'cv1', senderUserId: 'staff', body: 'Hi Anna', createdAt: new Date('2026-05-01T08:05:00Z') },
    ]);
    prisma.invoice.findMany.mockResolvedValue([{ number: 'INV-1', kind: 'BOOKING', grossCents: 10890, currency: 'EUR', customerSnapshot: { name: 'Anna Jansen' }, lines: [] }]);

    const data = await privacy.exportMyData('b1', 'c1');
    expect(data.profile).toMatchObject({ firstName: 'Anna', email: 'a@x.nl', phone: '+31612345678' });
    expect(data.bookings[0]).toMatchObject({ service: 'Deep clean', address: 'Damrak 1, 1012AB, Amsterdam' });
    expect(data.messages).toEqual([
      expect.objectContaining({ bookingId: 'bk1', from: 'you', body: 'Hello' }),
      expect.objectContaining({ bookingId: 'bk1', from: 'us', body: 'Hi Anna' }),
    ]);
    expect(data.invoices[0].number).toBe('INV-1');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'CUSTOMER_DATA_EXPORTED' }));
  });

  test('never includes other people or internal fields', async () => {
    const data = JSON.stringify(await privacy.exportMyData('b1', 'c1'));
    expect(data).not.toMatch(/stripeCustomerId|defaultPaymentMethodId|passwordHash|isInternal/);
  });

  test('scopes every query to this business and customer', async () => {
    await privacy.exportMyData('b1', 'c1');
    expect(prisma.booking.findMany.mock.calls[0][0].where).toEqual({ businessId: 'b1', customerId: 'c1' });
    expect(prisma.invoice.findMany.mock.calls[0][0].where).toEqual({ businessId: 'b1', customerId: 'c1' });
    expect(prisma.supportTicket.findMany.mock.calls[0][0].where).toEqual({ businessId: 'b1', customerId: 'c1' });
  });
});
