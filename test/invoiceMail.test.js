jest.mock('../src/config/database.js', () => ({
  invoice: { findFirst: jest.fn(), update: jest.fn() },
  customer: { findFirst: jest.fn() },
  business: { findUnique: jest.fn() },
}));
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/lib/customerNotify', () => ({ notifyCustomer: jest.fn() }));
jest.mock('../src/lib/notificationClient', () => ({ isEmailConfigured: jest.fn() }));

const prisma = require('../src/config/database.js');
const { audit } = require('../src/utils/audit');
const { notifyCustomer } = require('../src/lib/customerNotify');
const { isEmailConfigured } = require('../src/lib/notificationClient');
const mail = require('../src/modules/invoices/invoiceMail.service');
const { renderInvoicePdf } = require('../src/lib/invoicePdf');
const messages = require('../src/lib/messages');

const NOW = new Date('2026-11-12T09:00:00Z');
const line = (d, net, rate = 2100) => {
  const vat = Math.round((net * rate) / 10000);
  return { description: d, quantity: 1, netCents: net, vatCents: vat, grossCents: net + vat, vatRateBps: rate };
};
const inv = (over = {}) => ({
  id: 'inv1', businessId: 'biz', customerId: 'c1', kind: 'MONTHLY', number: '2026-00007', periodMonth: '2026-10',
  currency: 'eur', netCents: 10000, vatCents: 2100, grossCents: 12100, issuedAt: NOW, dueAt: new Date('2026-12-12T00:00:00Z'), paidAt: null,
  supplier: { name: 'Tod', iban: 'NL00BANK0123456789', address: { line1: 'Straat 1', city: 'Amsterdam' } },
  customerSnapshot: { name: 'Acme BV' }, lines: [line('Visit', 10000)], ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  isEmailConfigured.mockReturnValue(true);
  prisma.invoice.findFirst.mockResolvedValue(inv());
  prisma.customer.findFirst.mockResolvedValue({ id: 'c1', companyName: 'Acme BV', email: 'info@acme.nl', billingEmail: 'ap@acme.nl', language: 'nl' });
  prisma.business.findUnique.mockResolvedValue({ name: 'Tod', timezone: 'Europe/Amsterdam', subdomain: 'tod' });
  notifyCustomer.mockResolvedValue({ email: true });
});

test('emails the invoice to the billing address with PDF and UBL attached', async () => {
  const r = await mail.sendInvoiceEmail('biz', 'c1', 'inv1', 'u1', NOW);
  expect(r).toEqual({ emailed: true, to: 'ap@acme.nl', emailedAt: NOW });
  const [recipient, key, vars, opts] = notifyCustomer.mock.calls[0];
  expect(recipient.email).toBe('ap@acme.nl');
  expect(recipient.phone).toBeNull();
  expect(key).toBe('invoiceIssued');
  expect(vars.number).toBe('2026-00007');
  expect(opts.phone).toBe(false);
  expect(opts.attachments.map((a) => a.type)).toEqual(['application/pdf', 'application/xml']);
  expect(Buffer.from(opts.attachments[0].content, 'base64').slice(0, 4).toString()).toBe('%PDF');
  expect(Buffer.from(opts.attachments[1].content, 'base64').toString()).toContain('<Invoice');
  expect(prisma.invoice.update).toHaveBeenCalledWith({ where: { id: 'inv1' }, data: { emailedAt: NOW, emailedTo: 'ap@acme.nl' } });
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'INVOICE_EMAILED' }));
});

test('falls back to the account email, and uses the credit note template for credit notes', async () => {
  prisma.customer.findFirst.mockResolvedValue({ id: 'c1', companyName: 'Acme BV', email: 'info@acme.nl', language: 'en' });
  prisma.invoice.findFirst.mockResolvedValue(inv({ kind: 'CREDIT_NOTE', creditsNumber: '2026-00007', grossCents: -12100, dueAt: null, creditReason: 'Wrong price', lines: [{ ...line('Visit', -10000) }] }));
  const r = await mail.sendInvoiceEmail('biz', 'c1', 'inv1', 'u1', NOW);
  expect(r.to).toBe('info@acme.nl');
  expect(notifyCustomer.mock.calls[0][1]).toBe('creditNoteIssued');
  expect(notifyCustomer.mock.calls[0][2].amount).toMatch(/121/);
});

test('refuses without an address, without email set up, and for an unknown invoice', async () => {
  prisma.customer.findFirst.mockResolvedValue({ id: 'c1', email: null, billingEmail: null });
  await expect(mail.sendInvoiceEmail('biz', 'c1', 'inv1', 'u1')).rejects.toMatchObject({ status: 422 });
  prisma.customer.findFirst.mockResolvedValue({ id: 'c1', email: 'a@b.nl' });
  isEmailConfigured.mockReturnValue(false);
  await expect(mail.sendInvoiceEmail('biz', 'c1', 'inv1', 'u1')).rejects.toMatchObject({ status: 422 });
  isEmailConfigured.mockReturnValue(true);
  prisma.invoice.findFirst.mockResolvedValue(null);
  await expect(mail.sendInvoiceEmail('biz', 'c1', 'nope', 'u1')).rejects.toMatchObject({ status: 404 });
  expect(notifyCustomer).not.toHaveBeenCalled();
});

test('a failed delivery is a 502 and does not mark the invoice as emailed', async () => {
  notifyCustomer.mockResolvedValue({ email: false });
  await expect(mail.sendInvoiceEmail('biz', 'c1', 'inv1', 'u1')).rejects.toMatchObject({ status: 502 });
  expect(prisma.invoice.update).not.toHaveBeenCalled();
});

test('trySend never throws and reports the error', async () => {
  prisma.customer.findFirst.mockResolvedValue({ id: 'c1', email: null });
  const r = await mail.trySendInvoiceEmail('biz', 'c1', 'inv1', 'u1');
  expect(r.emailed).toBe(false);
  expect(r.emailError).toMatch(/billing email/);
});

test('templates exist in both languages and never go over WhatsApp', () => {
  for (const key of ['invoiceIssued', 'creditNoteIssued']) {
    expect(messages.NO_WHATSAPP.has(key)).toBe(true);
    for (const lang of ['nl', 'en']) {
      const m = messages.render(key, lang, { name: 'Acme', business: 'Tod', number: 'N1', invoice: 'I1', amount: '€ 1,00', due: '1 dec', link: 'https://x' });
      expect(m.subject).toContain('N1');
      expect(m.text).toContain('https://x');
    }
  }
});

test('the PDF renders for a long invoice and a credit note', async () => {
  const many = Array.from({ length: 80 }, (_, i) => line(`Visit ${i}`, 1000 + i));
  const pdf = await renderInvoicePdf(inv({ lines: many }));
  expect(pdf.slice(0, 4).toString()).toBe('%PDF');
  const cn = await renderInvoicePdf(inv({ kind: 'CREDIT_NOTE', creditsNumber: 'X', creditReason: 'Oops', lines: [line('Visit', -1000)] }));
  expect(cn.length).toBeGreaterThan(500);
});
