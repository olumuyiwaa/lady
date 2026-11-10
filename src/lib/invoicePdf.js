/**
 * A4 PDF of an invoice or credit note, for emailing and archiving. It carries what
 * invoices.service.renderInvoiceHtml shows (the same snapshot data, Dutch, VAT per
 * rate) so the PDF and the screen version never disagree.
 */
const PDFDocument = require('pdfkit');

const LEFT = 50;
const RIGHT = 545;
const COLS = [
  { key: 'desc', x: LEFT, w: 225, align: 'left' },
  { key: 'qty', x: 280, w: 35, align: 'right' },
  { key: 'net', x: 320, w: 70, align: 'right' },
  { key: 'rate', x: 395, w: 40, align: 'right' },
  { key: 'gross', x: 440, w: 105, align: 'right' },
];

const money = (cents, cur) => new Intl.NumberFormat('nl-NL', { style: 'currency', currency: String(cur || 'eur').toUpperCase() }).format((cents || 0) / 100);
const pct = (bps) => `${(bps / 100).toString().replace('.', ',')}%`;
const addressLines = (a) => {
  if (!a) return [];
  return [a.line1, a.line2, [a.postalCode, a.city].filter(Boolean).join(' ')].filter(Boolean);
};

/**
 * @param {object} inv  an Invoice row (supplier, customerSnapshot, lines, totals, kind, ...)
 * @param {string} [timeZone]
 * @returns {Promise<Buffer>}
 */
function renderInvoicePdf(inv, timeZone = 'Europe/Amsterdam') {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `${inv.kind === 'CREDIT_NOTE' ? 'Creditnota' : 'Factuur'} ${inv.number}`, Author: (inv.supplier && inv.supplier.name) || '' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const s = inv.supplier || {};
    const c = inv.customerSnapshot || {};
    const credit = inv.kind === 'CREDIT_NOTE';
    const date = (d) => new Intl.DateTimeFormat('nl-NL', { dateStyle: 'long', timeZone }).format(new Date(d));

    // Header: title and numbers on the left, supplier on the right.
    doc.font('Helvetica-Bold').fontSize(20).text(credit ? 'Creditnota' : 'Factuur', LEFT, 50);
    doc.font('Helvetica').fontSize(10).fillColor('#555');
    const meta = [`${credit ? 'Creditnotanummer' : 'Factuurnummer'}: ${inv.number}`];
    if (inv.kind === 'MONTHLY' && inv.periodMonth) meta.push(`Periode: ${inv.periodMonth}`);
    meta.push(`${credit ? 'Datum' : 'Factuurdatum'}: ${date(inv.issuedAt)}`);
    if (inv.dueAt && !inv.paidAt) meta.push(`Vervaldatum: ${date(inv.dueAt)}`);
    if (inv.paidAt) meta.push(`Betaald op: ${date(inv.paidAt)}`);
    doc.text(meta.join('\n'), LEFT, 78, { width: 250 });

    const supplier = [s.name, s.tradeName, ...addressLines(s.address), s.kvkNumber ? `KvK: ${s.kvkNumber}` : '', s.vatNumber ? `BTW-id: ${s.vatNumber}` : '', s.iban ? `IBAN: ${s.iban}` : ''].filter(Boolean);
    doc.fillColor('#111').font('Helvetica-Bold').text(supplier[0] || '', 330, 52, { width: RIGHT - 330, align: 'right' });
    doc.font('Helvetica').fillColor('#555').text(supplier.slice(1).join('\n'), 330, doc.y, { width: RIGHT - 330, align: 'right' });

    // Customer block.
    let y = Math.max(doc.y, 150) + 20;
    doc.fillColor('#111').font('Helvetica-Bold').text(credit ? 'Creditnota aan' : 'Factuur aan', LEFT, y);
    doc.font('Helvetica').fillColor('#111');
    const customer = [c.name, c.attn ? `t.a.v. ${c.attn}` : '', ...addressLines(c.address), c.kvkNumber ? `KvK: ${c.kvkNumber}` : '', c.vatNumber ? `BTW-id: ${c.vatNumber}` : '', c.email || ''].filter(Boolean);
    doc.text(customer.join('\n'), LEFT, doc.y, { width: 300 });

    if (credit) {
      doc.moveDown(0.8).font('Helvetica').text(`Betreft factuur ${inv.creditsNumber || ''}.`, LEFT, doc.y, { width: 495 });
      if (inv.creditReason) doc.text(`Reden: ${inv.creditReason}`, LEFT, doc.y, { width: 495 });
    }

    // Lines table.
    const header = () => {
      const top = doc.y + 14;
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#111');
      const labels = { desc: 'Omschrijving', qty: 'Aantal', net: 'Excl. BTW', rate: 'BTW', gross: 'Incl. BTW' };
      for (const col of COLS) doc.text(labels[col.key], col.x, top, { width: col.w, align: col.align });
      const lineY = top + 14;
      doc.moveTo(LEFT, lineY).lineTo(RIGHT, lineY).strokeColor('#999').lineWidth(0.7).stroke();
      doc.y = lineY + 6;
    };
    header();
    doc.font('Helvetica').fontSize(9);
    for (const l of inv.lines || []) {
      const h = doc.heightOfString(String(l.description || ''), { width: COLS[0].w });
      if (doc.y + h > 740) {
        doc.addPage();
        doc.y = 50;
        header();
        doc.font('Helvetica').fontSize(9);
      }
      const rowY = doc.y;
      doc.fillColor('#111');
      doc.text(String(l.description || ''), COLS[0].x, rowY, { width: COLS[0].w });
      doc.text(String(l.quantity ?? ''), COLS[1].x, rowY, { width: COLS[1].w, align: 'right' });
      doc.text(money(l.netCents, inv.currency), COLS[2].x, rowY, { width: COLS[2].w, align: 'right' });
      doc.text(pct(l.vatRateBps), COLS[3].x, rowY, { width: COLS[3].w, align: 'right' });
      doc.text(money(l.grossCents, inv.currency), COLS[4].x, rowY, { width: COLS[4].w, align: 'right' });
      doc.y = rowY + h + 6;
      doc.moveTo(LEFT, doc.y - 2).lineTo(RIGHT, doc.y - 2).strokeColor('#ddd').lineWidth(0.5).stroke();
    }

    // Totals with VAT per rate.
    const byRate = new Map();
    for (const l of inv.lines || []) byRate.set(l.vatRateBps, (byRate.get(l.vatRateBps) || 0) + (l.vatCents || 0));
    const vatRows = byRate.size > 0
      ? [...byRate.entries()].sort((a, b) => b[0] - a[0]).map(([bps, cents]) => [`BTW ${pct(bps)}`, cents])
      : [[`BTW ${pct(inv.vatRateBps || 0)}`, inv.vatCents]];
    const totals = [['Totaal excl. BTW', inv.netCents], ...vatRows, ['Totaal incl. BTW', inv.grossCents, true]];
    if (doc.y + totals.length * 16 + 60 > 780) doc.addPage();
    doc.y += 10;
    for (const [label, cents, bold] of totals) {
      const rowY = doc.y;
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10).fillColor('#111');
      doc.text(label, 320, rowY, { width: 115, align: 'left' });
      doc.text(money(cents, inv.currency), 440, rowY, { width: 105, align: 'right' });
      doc.y = rowY + 16;
    }

    // Notes.
    doc.font('Helvetica').fontSize(9).fillColor('#555');
    if (credit) {
      doc.moveDown(1).text('Dit bedrag wordt verrekend met uw openstaande facturen of aan u terugbetaald.', LEFT, doc.y, { width: 495 });
    } else if (inv.dueAt && !inv.paidAt && s.iban) {
      doc.moveDown(1).text(`Gelieve het totaalbedrag vóór ${date(inv.dueAt)} over te maken naar ${s.iban} onder vermelding van ${inv.number}.`, LEFT, doc.y, { width: 495 });
    }
    if (!credit && inv.creditedCents > 0) {
      doc.moveDown(0.5).text(`Op deze factuur is in totaal ${money(inv.creditedCents, inv.currency)} gecrediteerd met creditnota's.`, LEFT, doc.y, { width: 495 });
    }
    doc.end();
  });
}

module.exports = { renderInvoicePdf };
