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

const HEX = /^#[0-9a-f]{6}$/i;

/** Lighter tint of the brand colour for backgrounds (mixed with white). */
function tint(hex, amount) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * amount);
  return `#${[(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => mix(c).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Self-contained invoice for screen and print ("print to PDF"). Every value is
 * HTML-escaped: names, notes and service titles are user-controlled. No scripts
 * and no remote resources (the CSP blocks them), so the brand shows as a colour
 * and the business name rather than a logo.
 *
 * @param {string} [brandColor] the business's primary colour, '#rrggbb'
 */
function renderInvoiceHtml(inv, timeZone = 'Europe/Amsterdam', brandColor) {
  const s = inv.supplier || {};
  const c = inv.customerSnapshot || {};
  const color = HEX.test(String(brandColor || '')) ? brandColor : '#1f3f7a';
  const soft = tint(color, 0.92);
  const date = (d) => new Intl.DateTimeFormat('nl-NL', { dateStyle: 'long', timeZone }).format(new Date(d));
  const rate = `${(inv.vatRateBps / 100).toString().replace('.', ',')}%`;
  // VAT per rate. A monthly invoice can mix 21% and 9% lines; a single-rate invoice shows one row as before.
  const byRate = new Map();
  for (const l of inv.lines || []) byRate.set(l.vatRateBps, (byRate.get(l.vatRateBps) || 0) + (l.vatCents || 0));
  const pct = (bps) => `${(bps / 100).toString().replace('.', ',')}%`;
  const vatRows = byRate.size > 1
    ? [...byRate.entries()].sort((a, b) => b[0] - a[0]).map(([bps, cents]) => `<tr><td>BTW ${esc(pct(bps))}</td><td class="r">${money(cents, inv.currency)}</td></tr>`).join('')
    : `<tr><td>BTW ${esc(rate)}</td><td class="r">${money(inv.vatCents, inv.currency)}</td></tr>`;
  const credit = inv.kind === 'CREDIT_NOTE';
  const title = credit ? 'Creditnota' : 'Factuur';

  // Status badge: paid, overdue or open. A credit note has no payment status.
  const now = Date.now();
  let badge = '';
  if (!credit) {
    if (inv.paidAt) badge = '<span class="badge paid">Betaald</span>';
    else if (inv.dueAt && new Date(inv.dueAt).getTime() < now) badge = '<span class="badge late">Verlopen</span>';
    else badge = '<span class="badge open">Openstaand</span>';
  }

  const payBox = !credit && inv.dueAt && !inv.paidAt && s.iban
    ? `<div class="pay"><div class="pay-h">Betaalgegevens</div>
        <div class="pay-grid"><div><span class="k">Bedrag</span><strong>${money(inv.grossCents, inv.currency)}</strong></div>
        <div><span class="k">Vóór</span><strong>${esc(date(inv.dueAt))}</strong></div>
        <div><span class="k">IBAN</span><strong>${esc(s.iban)}</strong></div>
        <div><span class="k">Omschrijving</span><strong>${esc(inv.number)}</strong></div></div>
        <p class="muted small">Gelieve het totaalbedrag vóór ${esc(date(inv.dueAt))} over te maken naar ${esc(s.iban)} onder vermelding van ${esc(inv.number)}.</p></div>`
    : '';
  const creditNote = credit
    ? `<div class="note"><p>Betreft factuur <strong>${esc(inv.creditsNumber)}</strong>.<br>Reden: ${esc(inv.creditReason)}</p><p class="muted small">Dit bedrag wordt verrekend met uw openstaande facturen of aan u terugbetaald.</p></div>`
    : inv.creditedCents > 0
      ? `<div class="note"><p class="muted small">Op deze factuur is in totaal ${money(inv.creditedCents, inv.currency)} gecrediteerd met creditnota's.</p></div>`
      : '';
  const rows = (inv.lines || [])
    .map(
      (l) => `<tr><td>${esc(l.description)}</td><td class="r">${esc(l.quantity)}</td><td class="r">${money(l.netCents, inv.currency)}</td><td class="r">${(l.vatRateBps / 100).toString().replace('.', ',')}%</td><td class="r">${money(l.grossCents, inv.currency)}</td></tr>`
    )
    .join('');

  const meta = [
    [credit ? 'Creditnotanummer' : 'Factuurnummer', `<strong>${esc(inv.number)}</strong>`],
    ...(inv.kind === 'MONTHLY' && inv.periodMonth ? [['Periode', esc(inv.periodMonth)]] : []),
    [credit ? 'Datum' : 'Factuurdatum', esc(date(inv.issuedAt))],
    ...(inv.dueAt && !inv.paidAt ? [['Vervaldatum', esc(date(inv.dueAt))]] : []),
    ...(inv.paidAt ? [['Betaald op', esc(date(inv.paidAt))]] : []),
  ].map(([k, v]) => `<div><span class="k">${k}</span>${v}</div>`).join('');

  const supplierLines = [s.tradeName, ...addressLines(s.address)].filter(Boolean).map((l) => `<br>${esc(l)}`).join('');
  const customerLines = [c.attn ? `t.a.v. ${c.attn}` : '', ...addressLines(c.address), c.kvkNumber ? `KvK: ${c.kvkNumber}` : '', c.vatNumber ? `BTW-id: ${c.vatNumber}` : '', c.email || ''].filter(Boolean).map((l) => `<br>${esc(l)}`).join('');
  const footer = [s.name, s.kvkNumber ? `KvK: ${s.kvkNumber}` : '', s.vatNumber ? `BTW-id: ${s.vatNumber}` : '', s.iban ? `IBAN: ${s.iban}` : ''].filter(Boolean).map(esc).join(' &nbsp;·&nbsp; ');

  return `<!doctype html>
<html lang="nl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<!-- The dashboard opens this as a blob: page on the app origin, where no CSP response header applies. -->
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title} ${esc(inv.number)}</title>
<style>
  :root{--brand:${color};--soft:${soft}}
  *{box-sizing:border-box}
  body{margin:0;background:#eef1f5;font:14px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1f2937;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .sheet{max-width:800px;margin:24px auto;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 8px 30px rgba(16,24,40,.08)}
  .top{background:var(--brand);color:#fff;padding:28px 36px;display:flex;justify-content:space-between;align-items:flex-start;gap:24px}
  .top h1{margin:0;font-size:30px;letter-spacing:-.01em;line-height:1.1}
  .top .sup{text-align:right;font-size:13px;line-height:1.5;opacity:.95}
  .top .sup strong{font-size:16px}
  .body{padding:28px 36px 20px}
  .badge{display:inline-block;margin-top:10px;padding:3px 12px;border-radius:999px;font-size:12px;font-weight:700;background:#fff}
  .badge.paid{color:#15803d}.badge.open{color:#b45309}.badge.late{color:#b91c1c}
  .meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px 24px;padding:16px 18px;border-radius:12px;background:var(--soft)}
  .meta .k,.pay .k{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#6b7280;margin-bottom:2px}
  .to{margin:22px 0 4px}.to .k{display:block;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#6b7280;margin-bottom:4px}
  .to .name{font-size:16px;font-weight:700}
  .tw{overflow-x:auto}
  table{width:100%;border-collapse:collapse;margin:18px 0}
  th{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:#6b7280;text-align:left;padding:8px;border-bottom:2px solid var(--brand)}
  td{padding:11px 8px;border-bottom:1px solid #eceff3;vertical-align:top}
  .r{text-align:right;white-space:nowrap}
  tbody tr:nth-child(even) td{background:#fafbfc}
  .totwrap{display:flex;justify-content:flex-end}
  table.tot{width:auto;min-width:300px;margin:6px 0 18px}
  .tot td{border:0;padding:5px 8px;background:none!important}
  .tot tr.b td{border-top:2px solid var(--brand);padding-top:10px;font-size:17px;font-weight:700;color:var(--brand)}
  .muted{color:#6b7280}.small{font-size:12.5px}
  .pay{margin:8px 0 14px;padding:16px 18px;border:1px solid #e5e7eb;border-left:4px solid var(--brand);border-radius:10px}
  .pay-h{font-weight:700;margin-bottom:10px}
  .pay-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 20px}
  .pay p{margin:12px 0 0}
  .note{margin:8px 0 14px;padding:12px 16px;border-radius:10px;background:#f9fafb}.note p{margin:4px 0}
  .foot{padding:14px 36px 22px;border-top:1px solid #eceff3;text-align:center;font-size:12px;color:#9ca3af}
  @media (max-width:560px){.top,.body,.foot{padding-left:18px;padding-right:18px}.top{flex-direction:column}.top .sup{text-align:left}.sheet{margin:0;border-radius:0}}
  @page{size:A4;margin:12mm}
  @media print{body{background:#fff}.sheet{margin:0;box-shadow:none;border-radius:0;max-width:none}}
</style></head><body>
<div class="sheet">
<div class="top"><div><h1>${title}</h1>${badge}</div>
<div class="sup"><strong>${esc(s.name)}</strong>${supplierLines}</div></div>
<div class="body">
<div class="meta">${meta}</div>
<div class="to"><span class="k">${credit ? 'Creditnota aan' : 'Factuur aan'}</span><div class="name">${esc(c.name)}</div><div class="muted">${customerLines.replace(/^<br>/, '')}</div></div>
<div class="tw"><table><thead><tr><th>Omschrijving</th><th class="r">Aantal</th><th class="r">Excl. BTW</th><th class="r">BTW</th><th class="r">Incl. BTW</th></tr></thead><tbody>${rows}</tbody></table></div>
<div class="totwrap"><table class="tot"><tr><td>Totaal excl. BTW</td><td class="r">${money(inv.netCents, inv.currency)}</td></tr>${vatRows}<tr class="b"><td>Totaal incl. BTW</td><td class="r">${money(inv.grossCents, inv.currency)}</td></tr></table></div>
${creditNote}
${payBox}
</div>
<div class="foot">${footer}</div>
</div>
</body></html>`;
}

module.exports = { issueForBooking, listInvoices, getInvoice, getInvoiceForBooking, renderInvoiceHtml, generateUBLInvoiceXML, formatNumber, buildLines, esc };
