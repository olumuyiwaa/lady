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

const HEX = /^#[0-9a-f]{6}$/i;
const DEFAULT_BRAND = '#1f3f7a';
/** Mix a '#rrggbb' colour with white (amount 0..1) for soft backgrounds. */
function tint(hex, amount) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * amount);
  return `#${[(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => mix(c).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * @param {object} inv  an Invoice row (supplier, customerSnapshot, lines, totals, kind, ...)
 * @param {string} [timeZone]
 * @param {string} [brandColor] the business's primary colour, '#rrggbb'
 * @returns {Promise<Buffer>}
 */
function renderInvoicePdf(inv, timeZone = 'Europe/Amsterdam', brandColor) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, bufferPages: true, info: { Title: `${inv.kind === 'CREDIT_NOTE' ? 'Creditnota' : 'Factuur'} ${inv.number}`, Author: (inv.supplier && inv.supplier.name) || '' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const brand = HEX.test(String(brandColor || '')) ? brandColor : DEFAULT_BRAND;
    const soft = tint(brand, 0.92);
    const s = inv.supplier || {};
    const c = inv.customerSnapshot || {};
    const credit = inv.kind === 'CREDIT_NOTE';
    const date = (d) => new Intl.DateTimeFormat('nl-NL', { dateStyle: 'long', timeZone }).format(new Date(d));

    // Top band: title and status on the left, supplier on the right.
    doc.rect(0, 0, 595.28, 108).fill(brand);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(26).text(credit ? 'Creditnota' : 'Factuur', LEFT, 34, { width: 250 });
    if (!credit) {
      const late = !inv.paidAt && inv.dueAt && new Date(inv.dueAt).getTime() < Date.now();
      const label = inv.paidAt ? 'Betaald' : late ? 'Verlopen' : 'Openstaand';
      const col = inv.paidAt ? '#15803d' : late ? '#b91c1c' : '#b45309';
      const w = doc.font('Helvetica-Bold').fontSize(9).widthOfString(label) + 20;
      doc.roundedRect(LEFT, 72, w, 18, 9).fill('#ffffff');
      doc.fillColor(col).font('Helvetica-Bold').fontSize(9).text(label, LEFT, 77, { width: w, align: 'center' });
    }
    const supplier = [s.tradeName, ...addressLines(s.address)].filter(Boolean);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(12).text(s.name || '', 300, 30, { width: RIGHT - 300, align: 'right' });
    doc.font('Helvetica').fontSize(9).text(supplier.join('\n'), 300, doc.y + 2, { width: RIGHT - 300, align: 'right' });

    // Meta strip on a soft background.
    const meta = [[credit ? 'Creditnotanummer' : 'Factuurnummer', inv.number]];
    if (inv.kind === 'MONTHLY' && inv.periodMonth) meta.push(['Periode', inv.periodMonth]);
    meta.push([credit ? 'Datum' : 'Factuurdatum', date(inv.issuedAt)]);
    if (inv.dueAt && !inv.paidAt) meta.push(['Vervaldatum', date(inv.dueAt)]);
    if (inv.paidAt) meta.push(['Betaald op', date(inv.paidAt)]);
    doc.roundedRect(LEFT, 128, RIGHT - LEFT, 46, 8).fill(soft);
    const cw = (RIGHT - LEFT - 24) / meta.length;
    meta.forEach(([k, v], i) => {
      const x = LEFT + 12 + i * cw;
      doc.fillColor('#6b7280').font('Helvetica').fontSize(7.5).text(String(k).toUpperCase(), x, 138, { width: cw - 6 });
      doc.fillColor('#111827').font('Helvetica-Bold').fontSize(10).text(String(v), x, 150, { width: cw - 6 });
    });

    // Customer block.
    let y = 196;
    doc.fillColor('#6b7280').font('Helvetica').fontSize(7.5).text((credit ? 'Creditnota aan' : 'Factuur aan').toUpperCase(), LEFT, y);
    doc.fillColor('#111827').font('Helvetica-Bold').fontSize(12).text(c.name || '', LEFT, y + 12, { width: 320 });
    const customer = [c.attn ? `t.a.v. ${c.attn}` : '', ...addressLines(c.address), c.kvkNumber ? `KvK: ${c.kvkNumber}` : '', c.vatNumber ? `BTW-id: ${c.vatNumber}` : '', c.email || ''].filter(Boolean);
    doc.fillColor('#4b5563').font('Helvetica').fontSize(9.5).text(customer.join('\n'), LEFT, doc.y + 2, { width: 320 });

    if (credit) {
      doc.moveDown(0.8).fillColor('#111827').font('Helvetica').fontSize(9.5).text(`Betreft factuur ${inv.creditsNumber || ''}.`, LEFT, doc.y, { width: 495 });
      if (inv.creditReason) doc.text(`Reden: ${inv.creditReason}`, LEFT, doc.y, { width: 495 });
    }

    // Lines table.
    const header = () => {
      const top = doc.y + 16;
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#6b7280');
      const labels = { desc: 'OMSCHRIJVING', qty: 'AANTAL', net: 'EXCL. BTW', rate: 'BTW', gross: 'INCL. BTW' };
      for (const col of COLS) doc.text(labels[col.key], col.x, top, { width: col.w, align: col.align });
      const lineY = top + 14;
      doc.moveTo(LEFT, lineY).lineTo(RIGHT, lineY).strokeColor(brand).lineWidth(1.5).stroke();
      doc.y = lineY + 6;
    };
    header();
    doc.font('Helvetica').fontSize(9);
    let stripe = false;
    for (const l of inv.lines || []) {
      const h = doc.heightOfString(String(l.description || ''), { width: COLS[0].w });
      if (doc.y + h > 730) {
        doc.addPage();
        doc.y = 50;
        header();
        doc.font('Helvetica').fontSize(9);
      }
      const rowY = doc.y;
      if (stripe) doc.rect(LEFT, rowY - 4, RIGHT - LEFT, h + 12).fill('#f8fafc');
      stripe = !stripe;
      doc.fillColor('#111827').font('Helvetica').fontSize(9);
      doc.text(String(l.description || ''), COLS[0].x, rowY, { width: COLS[0].w });
      doc.text(String(l.quantity ?? ''), COLS[1].x, rowY, { width: COLS[1].w, align: 'right' });
      doc.text(money(l.netCents, inv.currency), COLS[2].x, rowY, { width: COLS[2].w, align: 'right' });
      doc.text(pct(l.vatRateBps), COLS[3].x, rowY, { width: COLS[3].w, align: 'right' });
      doc.text(money(l.grossCents, inv.currency), COLS[4].x, rowY, { width: COLS[4].w, align: 'right' });
      doc.y = rowY + h + 8;
      doc.moveTo(LEFT, doc.y - 3).lineTo(RIGHT, doc.y - 3).strokeColor('#e5e7eb').lineWidth(0.5).stroke();
    }

    // Totals with VAT per rate; the grand total sits in a brand-coloured bar.
    const byRate = new Map();
    for (const l of inv.lines || []) byRate.set(l.vatRateBps, (byRate.get(l.vatRateBps) || 0) + (l.vatCents || 0));
    const vatRows = byRate.size > 0
      ? [...byRate.entries()].sort((a, b) => b[0] - a[0]).map(([bps, cents]) => [`BTW ${pct(bps)}`, cents])
      : [[`BTW ${pct(inv.vatRateBps || 0)}`, inv.vatCents]];
    const rows = [['Totaal excl. BTW', inv.netCents], ...vatRows];
    if (doc.y + rows.length * 16 + 120 > 780) doc.addPage();
    doc.y += 10;
    for (const [label, cents] of rows) {
      const rowY = doc.y;
      doc.font('Helvetica').fontSize(10).fillColor('#374151');
      doc.text(label, 320, rowY, { width: 115, align: 'left' });
      doc.text(money(cents, inv.currency), 440, rowY, { width: 105, align: 'right' });
      doc.y = rowY + 16;
    }
    const barY = doc.y + 4;
    doc.roundedRect(310, barY, RIGHT - 310, 30, 6).fill(brand);
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(11).text('Totaal incl. BTW', 320, barY + 9, { width: 115 });
    doc.text(money(inv.grossCents, inv.currency), 440, barY + 9, { width: 100, align: 'right' });
    doc.y = barY + 44;

    // Payment instructions and notes.
    if (credit) {
      doc.font('Helvetica').fontSize(9).fillColor('#6b7280').text('Dit bedrag wordt verrekend met uw openstaande facturen of aan u terugbetaald.', LEFT, doc.y, { width: 495 });
    } else if (inv.dueAt && !inv.paidAt && s.iban) {
      const boxY = doc.y;
      doc.rect(LEFT, boxY, 3, 54).fill(brand);
      doc.fillColor('#111827').font('Helvetica-Bold').fontSize(10).text('Betaalgegevens', LEFT + 14, boxY + 2);
      const items = [['Bedrag', money(inv.grossCents, inv.currency)], ['Vóór', date(inv.dueAt)], ['IBAN', s.iban], ['Omschrijving', inv.number]];
      const iw = (RIGHT - LEFT - 14) / items.length;
      items.forEach(([k, v], i) => {
        const x = LEFT + 14 + i * iw;
        doc.fillColor('#6b7280').font('Helvetica').fontSize(7.5).text(k.toUpperCase(), x, boxY + 20, { width: iw - 6 });
        doc.fillColor('#111827').font('Helvetica-Bold').fontSize(9).text(String(v), x, boxY + 31, { width: iw - 6 });
      });
      doc.y = boxY + 66;
      doc.font('Helvetica').fontSize(9).fillColor('#6b7280').text(`Gelieve het totaalbedrag vóór ${date(inv.dueAt)} over te maken naar ${s.iban} onder vermelding van ${inv.number}.`, LEFT, doc.y, { width: 495 });
    }
    if (!credit && inv.creditedCents > 0) {
      doc.moveDown(0.5).font('Helvetica').fontSize(9).fillColor('#6b7280').text(`Op deze factuur is in totaal ${money(inv.creditedCents, inv.currency)} gecrediteerd met creditnota's.`, LEFT, doc.y, { width: 495 });
    }

    // Footer on every page: supplier identifiers and page numbers.
    const footer = [s.name, s.kvkNumber ? `KvK: ${s.kvkNumber}` : '', s.vatNumber ? `BTW-id: ${s.vatNumber}` : '', s.iban ? `IBAN: ${s.iban}` : ''].filter(Boolean).join('  ·  ');
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      doc.page.margins.bottom = 0; // draw below the margin without adding a page
      doc.moveTo(LEFT, 796).lineTo(RIGHT, 796).strokeColor('#e5e7eb').lineWidth(0.5).stroke();
      doc.font('Helvetica').fontSize(7.5).fillColor('#9ca3af').text(footer, LEFT, 804, { width: 400, lineBreak: false });
      if (range.count > 1) doc.text(`Pagina ${i + 1} van ${range.count}`, RIGHT - 90, 804, { width: 90, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

module.exports = { renderInvoicePdf };
