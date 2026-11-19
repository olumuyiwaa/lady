const prisma = require('../../config/database');
const { audit } = require('../../utils/audit');
const { getZonedParts } = require('../../utils/timezone');
const { vatRateFor, splitGross } = require('../../lib/vat');
const { generateUBLInvoiceXML } = require('../../lib/ubl');

/**
 * Customer invoices (factuur) with BTW.
 *
 * One invoice per booking (monthly invoices for business accounts are in
 * monthlyInvoices.service.js and reuse this numbering and rendering). VAT extracted from the VAT-inclusive
 * price, consecutive numbering per business, immutable snapshots of supplier
 * and customer. Not included yet: credit notes (needed to correct an issued
 * invoice), e-invoicing (UBL/Peppol), reverse-charge (BTW verlegd) B2B and
 * separate invoices for cancellation fees.
 */

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const pad = (n, w) => String(n).padStart(w, '0');

/** `2026-00042`: issue year (business timezone) + a per-business sequence that never restarts, so it stays gapless. */
function formatNumber(issuedAt, sequence, timeZone) {
  const year = getZonedParts(issuedAt, timeZone || 'Europe/Amsterdam').year;
  return `${year}-${pad(sequence, 5)}`;
}

function buildLines(booking, rateBps, totals) {
  const addOns = Array.isArray(booking.addOns) ? booking.addOns : [];
  const description = addOns.length
    ? `${booking.service.name} (incl. ${addOns.map((a) => a.name).join(', ')})`
    : booking.service.name;
  // One line for the whole amount the customer was quoted. Discounts, add-ons
  // and frequency pricing are already folded into quotedPriceCents; splitting
  // it into lines here would mean inventing numbers.
  const travel = Math.min(Math.max(booking.travelFeeCents || 0, 0), booking.quotedPriceCents);
  if (!(travel > 0) || !totals) {
    return [{ description, quantity: 1, ...splitGross(booking.quotedPriceCents, rateBps) }];
  }
  // Travel is its own line, as customers expect. The service line is the
  // remainder of the invoice totals, so the lines always add up to the
  // totals to the cent (splitting two grosses separately can differ by 1 cent).
  const t = splitGross(travel, rateBps);
  const km = booking.travelDistanceMeters != null ? ` (${(booking.travelDistanceMeters / 1000).toFixed(1).replace('.', ',')} km)` : '';
  return [
    {
      description,
      quantity: 1,
      netCents: totals.netCents - t.netCents,
      vatCents: totals.vatCents - t.vatCents,
      grossCents: totals.grossCents - t.grossCents,
      vatRateBps: rateBps,
    },
    { description: `Reiskosten / Travel${km}`, quantity: 1, ...t },
  ];
}

async function issueForBooking(businessId, bookingId, actorUserId) {
  const existing = await prisma.invoice.findFirst({ where: { businessId, bookingId } });
  if (existing) return existing; // idempotent

  const booking = await prisma.booking.findFirst({
    where: { id: bookingId, businessId },
    include: { customer: true, service: true, business: true },
  });
  if (!booking) throw httpError(404, 'Booking not found');
  if (booking.status === 'CANCELLED') throw httpError(422, 'A cancelled booking cannot be invoiced');
  if (booking.monthlyInvoiceId) throw httpError(422, 'This visit is already on a monthly invoice');
  if (!(booking.quotedPriceCents > 0)) throw httpError(422, 'Nothing to invoice: this booking has no price');

  const b = booking.business;
  if (!b.kvkNumber || !b.vatNumber) {
    throw httpError(422, 'Add your KvK number and BTW-id in your business settings before issuing invoices.');
  }

  const address = await prisma.businessAddress.findFirst({ where: { businessId }, orderBy: { createdAt: 'asc' } });
  const rateBps = vatRateFor(booking.service, b, booking.customer);
  const totals = splitGross(booking.quotedPriceCents, rateBps);
  const lines = buildLines(booking, rateBps, totals);
  const timeZone = b.timezone || 'Europe/Amsterdam';

  const supplier = {
    name: b.legalName || b.name,
    tradeName: b.legalName && b.legalName !== b.name ? b.name : null,
    kvkNumber: b.kvkNumber,
    vatNumber: b.vatNumber,
    iban: b.invoiceIban || null,
    address: address
      ? { line1: address.line1, line2: address.line2 || null, postalCode: address.postalCode, city: address.city, country: address.country }
      : null,
  };
  const b2b = require('../../lib/b2bAccount');
  const customer = {
    name: b2b.invoiceName(booking.customer),
    // Contact person on a company invoice ("t.a.v.").
    attn: b2b.isBusinessAccount(booking.customer)
      ? [booking.customer.firstName, booking.customer.lastName].filter(Boolean).join(' ') || null
      : null,
    kvkNumber: booking.customer.kvkNumber || null,
    vatNumber: booking.customer.vatNumber || null,
    email: booking.customer.billingEmail || booking.customer.email || null,
    address: {
      line1: booking.addressLine1,
      line2: booking.addressLine2 || null,
      postalCode: booking.postalCode || null,
      city: booking.city,
    },
  };

  const issuedAt = new Date();
  let created;
  try {
    created = await prisma.$transaction(async (tx) => {
      // Atomic increment: concurrent issuers get distinct, consecutive numbers.
      const counter = await tx.invoiceCounter.upsert({
        where: { businessId },
        create: { businessId, lastSequence: 1 },
        update: { lastSequence: { increment: 1 } },
      });
      return tx.invoice.create({
        data: {
          businessId,
          bookingId,
          customerId: booking.customerId,
          sequence: counter.lastSequence,
          number: formatNumber(issuedAt, counter.lastSequence, timeZone),
          currency: b.currency || 'eur',
          vatRateBps: totals.vatRateBps,
          netCents: totals.netCents,
          vatCents: totals.vatCents,
          grossCents: totals.grossCents,
          supplier,
          customerSnapshot: customer,
          lines,
          issuedAt,
          dueAt: booking.paymentStatus === 'PAID' ? null : b2b.dueDateFor(booking.customer, issuedAt),
          // Paid up front (card/iDEAL/gift card) -> mark paid.
          paidAt: booking.paymentStatus === 'PAID' ? issuedAt : null,
        },
      });
    });
  } catch (err) {
    // Two requests issued the same booking at once: the loser rolled back (its
    // sequence number is released with it - no gap) and returns the winner's invoice.
    if (err.code === 'P2002') {
      const winner = await prisma.invoice.findFirst({ where: { businessId, bookingId } });
      if (winner) return winner;
    }
    throw err;
  }

  await audit({
    businessId,
    actorUserId,
    action: 'INVOICE_ISSUED',
    entityType: 'Invoice',
    entityId: created.id,
    metadata: { bookingId, number: created.number, grossCents: created.grossCents },
  });
  return created;
}

async function listInvoices(businessId, { from, to, limit = 50, skip = 0 } = {}) {
  const where = { businessId };
  if (from || to) {
    where.issuedAt = {};
    if (from) where.issuedAt.gte = new Date(from);
    if (to) where.issuedAt.lte = new Date(to);
  }
  return prisma.invoice.findMany({
    where,
    orderBy: { sequence: 'desc' },
    take: Math.min(Math.max(Number(limit) || 50, 1), 200),
    skip: Math.max(Number(skip) || 0, 0),
  });
}

async function getInvoice(businessId, id) {
  const inv = await prisma.invoice.findFirst({ where: { id, businessId } });
  if (!inv) throw httpError(404, 'Invoice not found');
  return inv;
}

async function getInvoiceForBooking(businessId, bookingId, customerId) {
  const inv = await prisma.invoice.findFirst({ where: { businessId, bookingId, ...(customerId ? { customerId } : {}) } });
  if (!inv) throw httpError(404, 'No invoice has been issued for this booking yet');
  return inv;
}

// ---- printable HTML --------------------------------------------------------

const esc = (v) =>
  String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function money(cents, currency) {
  return new Intl.NumberFormat('nl-NL', { style: 'currency', currency: String(currency || 'eur').toUpperCase() }).format((cents || 0) / 100);
}

const addressLines = (a) => (a ? [a.line1, a.line2, [a.postalCode, a.city].filter(Boolean).join(' '), a.country].filter(Boolean) : []);

/**
 * Self-contained printable invoice (browser "print to PDF"). Every value is
 * HTML-escaped: names, notes and service titles are user-controlled.
 */
function renderInvoiceHtml(inv, timeZone = 'Europe/Amsterdam') {
  const s = inv.supplier || {};
  const c = inv.customerSnapshot || {};
  const date = (d) => new Intl.DateTimeFormat('nl-NL', { dateStyle: 'long', timeZone }).format(new Date(d));
  const rate = `${(inv.vatRateBps / 100).toString().replace('.', ',')}%`;
  // VAT per rate. A monthly invoice can mix 21% and 9% lines; a single-rate invoice shows one row as before.
  const byRate = new Map();
  for (const l of inv.lines || []) byRate.set(l.vatRateBps, (byRate.get(l.vatRateBps) || 0) + (l.vatCents || 0));
  const pct = (bps) => `${(bps / 100).toString().replace('.', ',')}%`;
  const vatRows = byRate.size > 1
    ? [...byRate.entries()].sort((a, b) => b[0] - a[0]).map(([bps, cents]) => `<tr><td>BTW ${esc(pct(bps))}</td><td class="r">${money(cents, inv.currency)}</td></tr>`).join('')
    : `<tr><td>BTW ${esc(rate)}</td><td class="r">${money(inv.vatCents, inv.currency)}</td></tr>`;
  const payNote = inv.dueAt && !inv.paidAt && s.iban
    ? `<p class="muted">Gelieve het totaalbedrag vóór ${esc(date(inv.dueAt))} over te maken naar ${esc(s.iban)} onder vermelding van ${esc(inv.number)}.</p>`
    : '';
  const credit = inv.kind === 'CREDIT_NOTE';
  const title = credit ? 'Creditnota' : 'Factuur';
  const creditNote = credit
    ? `<p>Betreft factuur <strong>${esc(inv.creditsNumber)}</strong>.<br>Reden: ${esc(inv.creditReason)}</p><p class="muted">Dit bedrag wordt verrekend met uw openstaande facturen of aan u terugbetaald.</p>`
    : inv.creditedCents > 0
      ? `<p class="muted">Op deze factuur is in totaal ${money(inv.creditedCents, inv.currency)} gecrediteerd met creditnota's.</p>`
      : '';
  const rows = (inv.lines || [])
    .map(
      (l) => `<tr><td>${esc(l.description)}</td><td class="r">${esc(l.quantity)}</td><td class="r">${money(l.netCents, inv.currency)}</td><td class="r">${(l.vatRateBps / 100).toString().replace('.', ',')}%</td><td class="r">${money(l.grossCents, inv.currency)}</td></tr>`
    )
    .join('');

  return `<!doctype html>
<html lang="nl"><head><meta charset="utf-8">
<!-- The dashboard opens this as a blob: page on the app origin, where no CSP response header applies. -->
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title} ${esc(inv.number)}</title>
<style>
  body{font:14px/1.5 system-ui,sans-serif;color:#111;max-width:760px;margin:32px auto;padding:0 16px}
  h1{font-size:22px;margin:0 0 4px} .muted{color:#555} .r{text-align:right}
  table{width:100%;border-collapse:collapse;margin:24px 0} th,td{padding:8px;border-bottom:1px solid #ddd;text-align:left}
  .cols{display:flex;justify-content:space-between;gap:24px} .tot td{border:0} .tot .b{font-weight:700}
  @media print{body{margin:0}}
</style></head><body>
<div class="cols"><div><h1>${title}</h1><div class="muted">${credit ? 'Creditnotanummer' : 'Factuurnummer'}: <strong>${esc(inv.number)}</strong>${inv.kind === 'MONTHLY' && inv.periodMonth ? `<br>Periode: ${esc(inv.periodMonth)}` : ''}<br>${credit ? 'Datum' : 'Factuurdatum'}: ${esc(date(inv.issuedAt))}${inv.dueAt && !inv.paidAt ? `<br>Vervaldatum: ${esc(date(inv.dueAt))}` : ''}${inv.paidAt ? `<br>Betaald op: ${esc(date(inv.paidAt))}` : ''}</div></div>
<div class="r"><strong>${esc(s.name)}</strong>${s.tradeName ? `<br>${esc(s.tradeName)}` : ''}${addressLines(s.address).map((l) => `<br>${esc(l)}`).join('')}<br>KvK: ${esc(s.kvkNumber)}<br>BTW-id: ${esc(s.vatNumber)}${s.iban ? `<br>IBAN: ${esc(s.iban)}` : ''}</div></div>
<p><strong>${credit ? 'Creditnota aan' : 'Factuur aan'}</strong><br>${esc(c.name)}${c.attn ? `<br>t.a.v. ${esc(c.attn)}` : ''}${addressLines(c.address).map((l) => `<br>${esc(l)}`).join('')}${c.kvkNumber ? `<br>KvK: ${esc(c.kvkNumber)}` : ''}${c.vatNumber ? `<br>BTW-id: ${esc(c.vatNumber)}` : ''}${c.email ? `<br>${esc(c.email)}` : ''}</p>
<table><thead><tr><th>Omschrijving</th><th class="r">Aantal</th><th class="r">Excl. BTW</th><th class="r">BTW</th><th class="r">Incl. BTW</th></tr></thead><tbody>${rows}</tbody></table>
<table class="tot" style="width:auto;margin-left:auto"><tr><td>Totaal excl. BTW</td><td class="r">${money(inv.netCents, inv.currency)}</td></tr>${vatRows}<tr class="b"><td class="b">Totaal incl. BTW</td><td class="r b">${money(inv.grossCents, inv.currency)}</td></tr></table>
${creditNote}
${payNote}
</body></html>`;
}

module.exports = { issueForBooking, listInvoices, getInvoice, getInvoiceForBooking, renderInvoiceHtml, generateUBLInvoiceXML, formatNumber, buildLines, esc };
