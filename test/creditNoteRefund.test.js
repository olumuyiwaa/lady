jest.mock('../src/config/database.js', () => {
  const db = {
    invoice: { findFirst: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    invoiceCounter: { upsert: jest.fn() },
    booking: { updateMany: jest.fn(), findFirst: jest.fn() },
    business: { findUnique: jest.fn() },
  };
  db.$transaction = jest.fn((cb) => cb(db));
  return db;
});
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/lib/stripeClient', () => ({ createRefund: jest.fn() }));

const prisma = require('../src/config/database.js');
const { audit } = require('../src/utils/audit');
const { createRefund } = require('../src/lib/stripeClient');
const credit = require('../src/modules/invoices/creditNotes.service');

const NOW = new Date('2026-11-12T09:00:00Z');
const line = { description: 'Clean', quantity: 1, netCents: 10000, vatCents: 2100, grossCents: 12100, vatRateBps: 2100, bookingId: 'b1' };
const invoice = (over = {}) => ({
  id: 'inv1', businessId: 'biz', customerId: 'c1', kind: 'BOOKING', bookingId: 'b1', number: '2026-00001',
  currency: 'eur', grossCents: 12100, paidAt: new Date('2026-11-10'), creditedLines: [], creditedCents: 0,
  supplier: { name: 'Tod' }, customerSnapshot: { name: 'Jan' }, lines: [line], ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  prisma.$transaction.mockImplementation((cb) => cb(prisma));
  prisma.invoice.findFirst.mockResolvedValue(invoice());
  prisma.invoice.updateMany.mockResolvedValue({ count: 1 });
  prisma.invoiceCounter.upsert.mockResolvedValue({ lastSequence: 2 });
  prisma.invoice.create.mockImplementation(async ({ data }) => ({ id: 'cn1', ...data }));
  prisma.business.findUnique.mockResolvedValue({ timezone: 'Europe/Amsterdam' });
  prisma.booking.findFirst.mockResolvedValue({ stripePaymentIntentId: 'pi_1', amountPaidCents: 12100, business: { stripeConnectedAccountId: 'acct_1' } });
  createRefund.mockResolvedValue({ id: 're_1' });
});

describe('credit note refund', () => {
  test('without refund:true nothing is refunded', async () => {
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Damaged' }, 'u1', NOW);
    expect(createRefund).not.toHaveBeenCalled();
    expect(cn.refunded).toBeUndefined();
  });

  test('refund:true on a paid single-visit invoice refunds the credited amount once-only', async () => {
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Damaged', refund: true }, 'u1', NOW);
    expect(createRefund).toHaveBeenCalledWith(expect.objectContaining({
      paymentIntentId: 'pi_1', amountCents: 12100, connectedAccountId: 'acct_1', idempotencyKey: 'credit-note-refund:cn1',
    }));
    expect(cn).toMatchObject({ refunded: true, refundId: 're_1', refundedCents: 12100 });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'CREDIT_NOTE_REFUNDED' }));
  });

  test('an unpaid invoice is credited but not refunded', async () => {
    prisma.invoice.findFirst.mockResolvedValue(invoice({ paidAt: null }));
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Damaged', refund: true }, 'u1', NOW);
    expect(createRefund).not.toHaveBeenCalled();
    expect(cn.refunded).toBe(false);
    expect(cn.refundError).toMatch(/not paid/);
  });

  test('a monthly invoice is credited but must be refunded by hand', async () => {
    prisma.invoice.findFirst.mockResolvedValue(invoice({ kind: 'MONTHLY', bookingId: null }));
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Damaged', refund: true }, 'u1', NOW);
    expect(createRefund).not.toHaveBeenCalled();
    expect(cn.refundError).toMatch(/single-visit/);
  });

  test('a Stripe failure keeps the credit note and reports the error', async () => {
    createRefund.mockRejectedValue(new Error('charge already refunded'));
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Damaged', refund: true }, 'u1', NOW);
    expect(cn.id).toBe('cn1');
    expect(cn.refunded).toBe(false);
    expect(cn.refundError).toMatch(/already refunded/);
  });

  test('a credit above what was paid online is not refunded', async () => {
    prisma.booking.findFirst.mockResolvedValue({ stripePaymentIntentId: 'pi_1', amountPaidCents: 5000, business: { stripeConnectedAccountId: null } });
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Damaged', refund: true }, 'u1', NOW);
    expect(createRefund).not.toHaveBeenCalled();
    expect(cn.refundError).toMatch(/more than was paid/);
  });
});
