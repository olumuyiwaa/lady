/**
 * Email an invoice or credit note to the company: Dutch or English by the customer's
 * language, with the PDF and the UBL file attached, and a link to the portal.
 *
 * The address is the billing email, else the account email. Sending is explicit (a
 * checkbox on issue, or the Email / Resend button); `emailedAt` / `emailedTo` record
 * the last send so staff can see what has gone out. Resending is always allowed.
 */
const prisma = require('../../config/database');
const { audit } = require('../../utils/audit');
const logger = require('../../config/logger');
const { notifyCustomer } = require('../../lib/customerNotify');
const { renderInvoicePdf } = require('../../lib/invoicePdf');
const { generateUBLInvoiceXML } = require('../../lib/ubl');
const { isEmailConfigured } = require('../../lib/notificationClient');
const { languageFor } = require('../../lib/i18n');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const fmtMoney = (cents, cur, lang) =>
  new Intl.NumberFormat(lang === 'en' ? 'en-NL' : 'nl-NL', { style: 'currency', currency: String(cur || 'eur').toUpperCase() }).format((cents || 0) / 100);

/** Where an invoice for this customer is sent, or null. */
function recipientEmail(customer) {
  return (customer && (customer.billingEmail || customer.email)) || null;
}

async function portalLink(businessId) {
  // The portal has its own host when PORTAL_URL is set.
  if (process.env.PORTAL_URL) return `${process.env.PORTAL_URL.replace(/\/$/, '')}/portal`;
  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { subdomain: true } });
  const base = process.env.APP_URL || 'https://app.todscleaning.nl';
  return biz && biz.subdomain ? `${base}/${biz.subdomain}/portal` : base;
}

/**
 * @returns {Promise<{ emailed: true, to: string, emailedAt: Date }>}
 * @throws 422 when there is no address or email is not configured; 502 when delivery failed
 */
async function sendInvoiceEmail(businessId, customerId, invoiceId, actorUserId, now = new Date()) {
  const inv = await prisma.invoice.findFirst({ where: { id: invoiceId, businessId, customerId } });
  if (!inv) throw httpError(404, 'Invoice not found');
  const customer = await prisma.customer.findFirst({ where: { id: customerId, businessId } });
  if (!customer) throw httpError(404, 'Customer not found');
  const to = recipientEmail(customer);
  if (!to) throw httpError(422, 'This company has no billing email. Add one first.');
  if (!isEmailConfigured()) throw httpError(422, 'Email is not set up on this server');

  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { name: true, timezone: true, branding: { select: { primaryColor: true } } } });
  const timeZone = (biz && biz.timezone) || 'Europe/Amsterdam';
  const lang = languageFor(customer);
  const credit = inv.kind === 'CREDIT_NOTE';

  const pdf = await renderInvoicePdf(inv, timeZone, biz && biz.branding && biz.branding.primaryColor);
  const xml = generateUBLInvoiceXML(inv);
  const base = `${credit ? 'creditnota' : 'factuur'}-${String(inv.number).replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const attachments = [
    { filename: `${base}.pdf`, content: pdf.toString('base64'), type: 'application/pdf' },
    { filename: `${base}.xml`, content: Buffer.from(xml, 'utf8').toString('base64'), type: 'application/xml' },
  ];

  const due = inv.dueAt && !inv.paidAt
    ? new Intl.DateTimeFormat(lang === 'en' ? 'en-NL' : 'nl-NL', { dateStyle: 'long', timeZone }).format(new Date(inv.dueAt))
    : '';
  const vars = {
    name: customer.companyName || customer.firstName || '',
    business: (biz && biz.name) || '',
    number: inv.number,
    invoice: inv.creditsNumber || '',
    amount: fmtMoney(Math.abs(inv.grossCents), inv.currency, lang),
    due,
    link: await portalLink(businessId),
  };

  const sent = await notifyCustomer({ ...customer, email: to, phone: null }, credit ? 'creditNoteIssued' : 'invoiceIssued', vars, { phone: false, attachments });
  if (!sent.email) throw httpError(502, 'The email could not be delivered. Try again in a moment.');

  await prisma.invoice.update({ where: { id: inv.id }, data: { emailedAt: now, emailedTo: to } });
  await audit({ businessId, actorUserId, action: 'INVOICE_EMAILED', entityType: 'Invoice', entityId: inv.id, metadata: { number: inv.number, to } });
  return { emailed: true, to, emailedAt: now };
}

/** Best effort, for "email it when issuing": never fails the issue itself. */
async function trySendInvoiceEmail(businessId, customerId, invoiceId, actorUserId) {
  try {
    const r = await sendInvoiceEmail(businessId, customerId, invoiceId, actorUserId);
    return { emailed: true, to: r.to, emailError: null };
  } catch (e) {
    logger.warn('invoice email failed after issue', { invoiceId, error: e.message });
    return { emailed: false, to: null, emailError: e.message };
  }
}

module.exports = { sendInvoiceEmail, trySendInvoiceEmail, recipientEmail };
