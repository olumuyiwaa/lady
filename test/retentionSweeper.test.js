jest.mock('../src/config/database.js', () => ({ customer: { findMany: jest.fn() } }));
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/modules/customers/customers.service', () => ({ anonymizeCustomer: jest.fn(), REDACTED: 'Verwijderd' }));
jest.mock('../src/modules/bookings/autoCharge', () => ({ removeSavedMethod: jest.fn() }));

const prisma = require('../src/config/database.js');
const customers = require('../src/modules/customers/customers.service');
const { sweepInactiveCustomers, retentionYears, cutoffFor } = require('../src/workers/retentionSweeper');

const NOW = new Date('2026-12-01T10:00:00Z');
beforeEach(() => jest.clearAllMocks());

test('defaults to 7 years, 0 disables, junk falls back', () => {
  expect(retentionYears({})).toBe(7);
  expect(retentionYears({ CUSTOMER_RETENTION_YEARS: '' })).toBe(7);
  expect(retentionYears({ CUSTOMER_RETENTION_YEARS: '3' })).toBe(3);
  expect(retentionYears({ CUSTOMER_RETENTION_YEARS: '0' })).toBe(0);
  expect(retentionYears({ CUSTOMER_RETENTION_YEARS: 'abc' })).toBe(7);
  expect(retentionYears({ CUSTOMER_RETENTION_YEARS: '-2' })).toBe(7);
});

test('does nothing when switched off', async () => {
  const out = await sweepInactiveCustomers({ now: NOW, years: 0 });
  expect(out.enabled).toBe(false);
  expect(prisma.customer.findMany).not.toHaveBeenCalled();
});

test('asks only for old, non-company, not-yet-erased customers with no recent visit', async () => {
  prisma.customer.findMany.mockResolvedValue([]);
  await sweepInactiveCustomers({ now: NOW, years: 7 });
  const where = prisma.customer.findMany.mock.calls[0][0].where;
  const cutoff = cutoffFor(NOW, 7);
  expect(cutoff.toISOString()).toBe('2019-12-01T10:00:00.000Z');
  expect(where).toMatchObject({ createdAt: { lt: cutoff }, companyName: null, NOT: { firstName: 'Verwijderd' }, bookings: { none: { scheduledStart: { gte: cutoff } } } });
});

test('anonymises each match and keeps going after a failure', async () => {
  prisma.customer.findMany.mockResolvedValue([{ id: 'a', businessId: 'b' }, { id: 'b', businessId: 'b' }]);
  customers.anonymizeCustomer.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce();
  const out = await sweepInactiveCustomers({ now: NOW, years: 7 });
  expect(out).toMatchObject({ scanned: 2, anonymised: 1, errors: 1 });
  expect(customers.anonymizeCustomer).toHaveBeenCalledTimes(2);
});
