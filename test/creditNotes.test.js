jest.mock('../src/config/database.js', () => {
  const db = {
    invoice: { findFirst: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    invoiceCounter: { upsert: jest.fn() },
    booking: { updateMany: jest.fn() },
    business: { findUnique: jest.fn() },
  };
  db.$transaction = jest.fn((cb) => cb(db));
  return db;
});
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));

const prisma = require('../src/config/database.js');
const { audit } = require('../src/utils/audit');
const credit = require('../src/modules/invoices/creditNotes.service');
const invoices = require('../src/modules/invoices/invoices.service');
const { generateUBLInvoiceXML } = require('../src/lib/ubl');
const { owedCents } = require('../src/lib/invoiceOwed');

const NOW = new Date('2026-11-12T09:00:00Z');
const ln = (bookingId, description, net, rate = 2100) => {
  const vat = Math.round((net * rate) / 10000);
  return { description, quantity: 1, netCents: net, vatCents: vat, grossCents: net + vat, vatRateBps: rate, bookingId };
};
const monthly = (over = {}) => ({
  id: 'inv1', businessId: 'biz', customerId: 'c1', kind: 'MONTHLY', number: '2026-00007', periodMonth: '2026-10', periodKey: '2026-10',
  currency: 'eur', netCents: 0, vatCents: 0, grossCents: 0, paidAt: null, creditedLines: [], creditedCents: 0,
  supplier: { name: 'Tod', kvkNumber: '1', vatNumber: 'NL1' }, customerSnapshot: { name: 'Acme BV' },
  lines: [ln('b1', 'Visit 1', 10000), ln('b1', 'Travel 1', 1000), ln('b2', 'Visit 2', 20000), ln('b3', 'Window', 5000, 900)],
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  prisma.invoice.findFirst.mockResolvedValue(monthly());
  prisma.invoice.updateMany.mockResolvedValue({ count: 1 });
  prisma.invoiceCounter.upsert.mockResolvedValue({ lastSequence: 9 });
  prisma.invoice.create.mockImplementation(async ({ data }) => ({ id: 'cn1', ...data }));
  prisma.business.findUnique.mockResolvedValue({ timezone: 'Europe/Amsterdam' });
});

describe('issueCreditNote', () => {
  test('credits the whole invoice: negative lines, own number, reference and reason, month freed', async () => {
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Wrong prices' }, 'u1', NOW);
    expect(cn).toMatchObject({ kind: 'CREDIT_NOTE', creditsInvoiceId: 'inv1', creditsNumber: '2026-00007', creditReason: 'Wrong prices', sequence: 9, bookingId: null, paidAt: null, dueAt: null, originalPaid: false });
    expect(cn.lines).toHaveLength(4);
    expect(cn.lines.every((l) => l.netCents < 0 && l.vatCents < 0 && l.grossCents < 0)).toBe(true);
    expect(cn.lines.map((l) => l.creditsLineIndex)).toEqual([0, 1, 2, 3]);
    const orig = monthly().lines;
    expect(cn.grossCents).toBe(-orig.reduce((a, l) => a + l.grossCents, 0));
    expect(cn.netCents + cn.vatCents).toBe(cn.grossCents);
    expect(cn.vatRateBps).toBe(2100);
    const upd = prisma.invoice.updateMany.mock.calls[0][0];
    expect(upd.data.creditedLines).toEqual({ push: [0, 1, 2, 3] });
    expect(upd.data.creditedCents).toEqual({ increment: -cn.grossCents });
    expect(upd.data.periodKey).toBeNull(); // fully credited: the month can be invoiced again
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'CREDIT_NOTE_ISSUED' }));
  });

  test('credits chosen lines; a visit travel line goes with its service line; visits are released', async () => {
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Visit 1 did not happen', lineIndexes: [0] }, 'u1', NOW);
    expect(cn.lines.map((l) => l.creditsLineIndex)).toEqual([0, 1]);
    const upd = prisma.invoice.updateMany.mock.calls[0][0];
    expect(upd.data.creditedLines).toEqual({ push: [0, 1] });
    expect('periodKey' in upd.data).toBe(false); // partial: still in force
    expect(prisma.booking.updateMany).toHaveBeenCalledWith({ where: { monthlyInvoiceId: 'inv1', id: { in: ['b1'] } }, data: { monthlyInvoiceId: null } });
  });

  test('a line can be credited only once', async () => {
    prisma.invoice.findFirst.mockResolvedValue(monthly({ creditedLines: [0, 1], creditedCents: 12100 }));
    await expect(credit.issueCreditNote('biz', 'inv1', { reason: 'again', lineIndexes: [0] }, 'u1', NOW)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/already credited/) });
    const cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'the rest' }, 'u1', NOW);
    expect(cn.lines.map((l) => l.creditsLineIndex)).toEqual([2, 3]);
    expect(prisma.invoice.updateMany.mock.calls[0][0].data.periodKey).toBeNull();
    prisma.invoice.findFirst.mockResolvedValue(monthly({ creditedLines: [0, 1, 2, 3] }));
    await expect(credit.issueCreditNote('biz', 'inv1', { reason: 'nothing left' }, 'u1', NOW)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/fully credited/) });
  });

  test('two staff crediting the same line: the loser gets a 409 and nothing is numbered', async () => {
    prisma.invoice.updateMany.mockResolvedValue({ count: 0 });
    await expect(credit.issueCreditNote('biz', 'inv1', { reason: 'race' }, 'u1', NOW)).rejects.toMatchObject({ status: 409 });
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(prisma.invoiceCounter.upsert).not.toHaveBeenCalled();
  });

  test('refuses bad input, credit notes, other businesses; says when the invoice was already paid', async () => {
    await expect(credit.issueCreditNote('biz', 'inv1', { reason: ' x ' }, 'u1', NOW)).rejects.toMatchObject({ status: 422 });
    await expect(credit.issueCreditNote('biz', 'inv1', { reason: 'ok reason', lineIndexes: [] }, 'u1', NOW)).rejects.toMatchObject({ status: 422 });
    await expect(credit.issueCreditNote('biz', 'inv1', { reason: 'ok reason', lineIndexes: [9] }, 'u1', NOW)).rejects.toMatchObject({ status: 422 });
    prisma.invoice.findFirst.mockResolvedValue(monthly({ kind: 'CREDIT_NOTE' }));
    await expect(credit.issueCreditNote('biz', 'inv1', { reason: 'ok reason' }, 'u1', NOW)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/cannot be credited/) });
    prisma.invoice.findFirst.mockResolvedValue(null);
    await expect(credit.issueCreditNote('biz', 'nope', { reason: 'ok reason' }, 'u1', NOW)).rejects.toMatchObject({ status: 404 });
    expect(prisma.invoice.findFirst.mock.calls.at(-1)[0].where).toEqual({ id: 'nope', businessId: 'biz' });
    prisma.invoice.findFirst.mockResolvedValue(monthly({ paidAt: new Date('2026-11-01') }));
    expect((await credit.issueCreditNote('biz', 'inv1', { reason: 'refund owed' }, 'u1', NOW)).originalPaid).toBe(true);
  });

  test('a per-booking invoice is credited without touching bookings', async () => {
    prisma.invoice.findFirst.mockResolvedValue(monthly({ kind: 'BOOKING', periodKey: null, periodMonth: null, lines: [ln(undefined, 'Clean', 10000)] }));
    await credit.issueCreditNote('biz', 'inv1', { reason: 'Goodwill refund' }, 'u1', NOW);
    expect(prisma.booking.updateMany).not.toHaveBeenCalled();
    expect('periodKey' in prisma.invoice.updateMany.mock.calls[0][0].data).toBe(false);
  });
});

describe('what is owed', () => {
  test('gross less credit; nothing for paid invoices and credit notes', () => {
    expect(owedCents({ kind: 'MONTHLY', grossCents: 10000, creditedCents: 2500 })).toBe(7500);
    expect(owedCents({ kind: 'MONTHLY', grossCents: 10000, creditedCents: 10000 })).toBe(0);
    expect(owedCents({ kind: 'MONTHLY', grossCents: 10000, paidAt: new Date() })).toBe(0);
    expect(owedCents({ kind: 'CREDIT_NOTE', grossCents: -10000 })).toBe(0);
  });
});

describe('documents', () => {
  let cn;
  beforeEach(async () => {
    cn = await credit.issueCreditNote('biz', 'inv1', { reason: 'Wrong prices <b>' }, 'u1', NOW);
  });
  test('HTML is a Dutch creditnota that names the invoice and the reason, escaped', () => {
    const html = invoices.renderInvoiceHtml({ ...cn, issuedAt: NOW });
    expect(html).toContain('<h1>Creditnota</h1>');
    expect(html).toContain('Creditnotanummer');
    expect(html).toContain('2026-00007');
    expect(html).toContain('Wrong prices &lt;b&gt;');
    expect(html).not.toContain('Wrong prices <b>');
    expect(html).toContain('BTW 21%');
    expect(html).toContain('BTW 9%');
  });
  test('an invoice with credit shows how much was credited', () => {
    const html = invoices.renderInvoiceHtml({ ...monthly(), issuedAt: NOW, creditedCents: 12100, netCents: 1, vatCents: 1, grossCents: 2 });
    expect(html).toContain('gecrediteerd');
  });
  test('UBL is a CreditNote 381 with positive amounts and a reference to the invoice', () => {
    const xml = generateUBLInvoiceXML({ ...cn, issuedAt: NOW });
    expect(xml).toContain('<CreditNote ');
    expect(xml).toContain('<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>');
    expect(xml).toContain('<cac:InvoiceDocumentReference><cbc:ID>2026-00007</cbc:ID>');
    expect(xml).toContain('<cac:CreditNoteLine>');
    expect(xml).toContain('<cbc:CreditedQuantity>');
    expect(xml).not.toContain('InvoiceLine');
    expect(xml).not.toMatch(/Amount[^>]*>-/);
    expect(xml).toContain(`<cbc:PayableAmount currencyID="EUR">${(Math.abs(cn.grossCents) / 100).toFixed(2)}</cbc:PayableAmount>`);
  });
});
