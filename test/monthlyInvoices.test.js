jest.mock('../src/config/database.js', () => {
  const db = {
    customer: { findFirst: jest.fn() },
    business: { findUnique: jest.fn() },
    businessAddress: { findFirst: jest.fn() },
    customerAddress: { findFirst: jest.fn() },
    booking: { findMany: jest.fn(), updateMany: jest.fn() },
    invoice: { findFirst: jest.fn(), create: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    invoiceCounter: { upsert: jest.fn() },
  };
  db.$transaction = jest.fn((cb) => cb(db));
  return db;
});
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));

const prisma = require('../src/config/database.js');
const { audit } = require('../src/utils/audit');
const svc = require('../src/modules/invoices/monthlyInvoices.service');
const invoices = require('../src/modules/invoices/invoices.service');

const NOW = new Date('2026-11-09T08:00:00Z');
const business = { name: 'Tod', legalName: 'Tod Cleaning B.V.', kvkNumber: '12345678', vatNumber: 'NL123456789B01', invoiceIban: 'NL91ABNA0417164300', vatRateBps: 2100, currency: 'eur', timezone: 'Europe/Amsterdam' };
const company = { id: 'c1', businessId: 'biz', firstName: 'Anna', lastName: 'de Vries', email: 'a@acme.nl', companyName: 'Acme BV', kvkNumber: '87654321', vatNumber: 'NL987654321B01', billingEmail: 'ap@acme.nl', paymentTermsDays: 30 };
const visit = (id, day, over = {}) => ({
  id, status: 'COMPLETED', quotedPriceCents: 12100, paymentStatus: 'UNPAID', invoice: null, monthlyInvoiceId: null,
  scheduledStart: new Date(Date.UTC(2026, 9, day, 9)), addressLine1: 'Damrak 1', addressLine2: null, postalCode: '1012 LG', city: 'Amsterdam',
  addOns: null, travelFeeCents: null, travelDistanceMeters: null, service: { name: 'Office clean', vatRateBps: null }, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  prisma.customer.findFirst.mockResolvedValue(company);
  prisma.business.findUnique.mockResolvedValue(business);
  prisma.businessAddress.findFirst.mockResolvedValue({ line1: 'Kalverstraat 1', postalCode: '1012 NX', city: 'Amsterdam', country: 'NL' });
  prisma.customerAddress.findFirst.mockResolvedValue(null);
  prisma.invoice.findFirst.mockResolvedValue(null);
  prisma.invoiceCounter.upsert.mockResolvedValue({ lastSequence: 7 });
  prisma.invoice.create.mockImplementation(async ({ data }) => ({ id: 'inv1', ...data }));
  prisma.booking.updateMany.mockImplementation(async ({ where }) => ({ count: where.id.in.length }));
  prisma.booking.findMany.mockResolvedValue([visit('b1', 3), visit('b2', 10)]);
});

describe('issueMonthly', () => {
  test('issues one numbered invoice for the month with a line per visit, VAT, due date and IBAN', async () => {
    const inv = await svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW);
    expect(inv).toMatchObject({ kind: 'MONTHLY', periodMonth: '2026-10', bookingId: null, sequence: 7, grossCents: 24200, netCents: 20000, vatCents: 4200, vatRateBps: 2100 });
    expect(inv.number).toMatch(/^2026-00007$/);
    expect(inv.lines).toHaveLength(2);
    expect(inv.lines[0].description).toContain('Damrak 1');
    expect(inv.lines.reduce((a, l) => a + l.grossCents, 0)).toBe(inv.grossCents);
    expect(inv.supplier).toMatchObject({ kvkNumber: '12345678', vatNumber: 'NL123456789B01', iban: 'NL91ABNA0417164300' });
    expect(inv.customerSnapshot).toMatchObject({ name: 'Acme BV', kvkNumber: '87654321', vatNumber: 'NL987654321B01', email: 'ap@acme.nl' });
    expect(inv.dueAt.getTime() - inv.issuedAt.getTime()).toBe(30 * 24 * 3600 * 1000);
    expect(inv.paidAt).toBeNull();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'INVOICE_ISSUED' }));
  });

  test('claims exactly the visits it billed so none is billed twice', async () => {
    await svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW);
    const call = prisma.booking.updateMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ id: { in: ['b1', 'b2'] }, monthlyInvoiceId: null, invoice: { is: null } });
    expect(call.data).toEqual({ monthlyInvoiceId: 'inv1' });
  });

  test('rolls back when a visit was invoiced in the meantime', async () => {
    prisma.booking.updateMany.mockResolvedValue({ count: 1 });
    await expect(svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW)).rejects.toMatchObject({ status: 409 });
  });

  test('is idempotent: a second call returns the existing invoice', async () => {
    prisma.invoice.findFirst.mockResolvedValue({ id: 'old', number: '2026-00001' });
    await expect(svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW)).resolves.toEqual({ id: 'old', number: '2026-00001' });
    expect(prisma.invoice.create).not.toHaveBeenCalled();
  });

  test('a concurrent issue that loses the unique race returns the winner', async () => {
    prisma.invoice.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'winner' });
    prisma.invoice.create.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW)).resolves.toEqual({ id: 'winner' });
  });

  test('refuses a month that is not over, bad input, non-company customers and missing tax numbers', async () => {
    await expect(svc.issueMonthly('biz', 'c1', '2026-11', 'u1', NOW)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/not ended/) });
    await expect(svc.issueMonthly('biz', 'c1', 'october', 'u1', NOW)).rejects.toMatchObject({ status: 422 });
    prisma.customer.findFirst.mockResolvedValueOnce({ ...company, companyName: null });
    await expect(svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW)).rejects.toMatchObject({ status: 422 });
    prisma.business.findUnique.mockResolvedValueOnce({ ...business, vatNumber: null });
    await expect(svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/KvK/) });
  });

  test('leaves off visits that are paid, partly paid, already invoiced or not completed; errors when nothing is left', async () => {
    prisma.booking.findMany.mockResolvedValue([
      visit('ok', 2),
      visit('paid', 3, { paymentStatus: 'PAID' }),
      visit('dep', 4, { paymentStatus: 'DEPOSIT_PAID' }),
      visit('own', 5, { invoice: { id: 'x' } }),
      visit('mon', 6, { monthlyInvoiceId: 'other' }),
      visit('open', 7, { status: 'CONFIRMED' }),
    ]);
    await svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW);
    expect(prisma.booking.updateMany.mock.calls[0][0].where.id.in).toEqual(['ok']);

    prisma.invoice.findFirst.mockResolvedValue(null);
    prisma.booking.findMany.mockResolvedValue([visit('paid', 3, { paymentStatus: 'PAID' })]);
    await expect(svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/Nothing to invoice/) });
  });

  test('mixed VAT rates: lines carry their own rate, totals add up, travel is its own line', async () => {
    prisma.booking.findMany.mockResolvedValue([
      visit('a', 3, { travelFeeCents: 1210, travelDistanceMeters: 12000 }),
      visit('b', 4, { quotedPriceCents: 10900, service: { name: 'Window clean', vatRateBps: 900 } }),
    ]);
    const inv = await svc.issueMonthly('biz', 'c1', '2026-10', 'u1', NOW);
    expect(inv.lines.map((l) => l.vatRateBps).sort((a, b) => a - b)).toEqual([900, 2100, 2100]);
    expect(inv.grossCents).toBe(12100 + 10900);
    expect(inv.netCents + inv.vatCents).toBe(inv.grossCents);
    expect(inv.vatRateBps).toBe(2100);
    const html = invoices.renderInvoiceHtml({ ...inv, id: 'inv1' });
    expect(html).toContain('BTW 21%');
    expect(html).toContain('BTW 9%');
    expect(html).toContain('Periode</span>2026-10');
    expect(html).toContain('NL91ABNA0417164300');
  });
});

describe('previewMonthly', () => {
  test('reports what would be billed and why visits are left off', async () => {
    prisma.booking.findMany.mockResolvedValue([visit('ok', 2), visit('paid', 3, { paymentStatus: 'PAID' })]);
    const r = await svc.previewMonthly('biz', 'c1', '2026-10', NOW);
    expect(r).toMatchObject({ month: '2026-10', visits: 1, grossCents: 12100, monthEnded: true, taxIdentifiersSet: true, existingInvoiceId: null });
    expect(r.skipped).toEqual([expect.objectContaining({ bookingId: 'paid', reason: 'PAYMENT_ALREADY_RECORDED' })]);
  });
});

describe('markPaid', () => {
  test('sets the paid date once and logs it', async () => {
    prisma.invoice.findFirst.mockResolvedValue({ id: 'inv1', number: '2026-00007', grossCents: 1, paidAt: null });
    prisma.invoice.update.mockResolvedValue({ id: 'inv1', paidAt: NOW });
    await svc.markPaid('biz', 'c1', 'inv1', 'u1', NOW);
    expect(prisma.invoice.update).toHaveBeenCalledWith({ where: { id: 'inv1' }, data: { paidAt: NOW } });
    prisma.invoice.findFirst.mockResolvedValue({ id: 'inv1', paidAt: new Date('2026-11-01') });
    await svc.markPaid('biz', 'c1', 'inv1', 'u1', NOW);
    expect(prisma.invoice.update).toHaveBeenCalledTimes(1);
  });
  test('an invoice of another company is not found', async () => {
    prisma.invoice.findFirst.mockResolvedValue(null);
    await expect(svc.markPaid('biz', 'c1', 'inv9', 'u1')).rejects.toMatchObject({ status: 404 });
    expect(prisma.invoice.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'inv9', businessId: 'biz', customerId: 'c1' });
  });
});

describe('a visit on a monthly invoice cannot also get its own invoice', () => {
  test('issueForBooking refuses it', async () => {
    prisma.invoice.findFirst.mockResolvedValue(null);
    prisma.booking.findFirst = jest.fn().mockResolvedValue({ ...visit('b1', 3), monthlyInvoiceId: 'inv1', customer: company, business, service: { name: 'x' } });
    await expect(invoices.issueForBooking('biz', 'b1', 'u1')).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/monthly invoice/) });
  });
});
