/**
 * What is still owed on an invoice: its gross total less what credit notes have
 * reversed, or nothing once it is paid. A credit note itself is never "owed".
 */
function owedCents(inv) {
  if (!inv || inv.kind === 'CREDIT_NOTE' || inv.paidAt) return 0;
  return Math.max(0, (inv.grossCents || 0) - (inv.creditedCents || 0));
}

module.exports = { owedCents };
