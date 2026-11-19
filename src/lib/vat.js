/**
 * BTW / VAT helpers. Every price in Tod Cleaning Services is VAT-INCLUSIVE (gross): that is
 * how consumer prices must be displayed in the Netherlands. VAT is therefore
 * extracted from the gross amount, never added on top, so what the customer
 * was quoted is exactly what they are charged and invoiced.
 *
 * Rates are basis points: 1200 = 12%, 900 = 9%.
 *
 * Two standard rates: homes (private customers) and businesses (customers with
 * a company account). A service can override both with its own rate.
 */
const DEFAULT_VAT_RATE_BPS = 900; // homes
const DEFAULT_BUSINESS_VAT_RATE_BPS = 1200; // business (company) customers

function envRate(name, fallback) {
  const n = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** True for a business (B2B) customer: one set up with a company name. */
function isBusinessCustomer(customer) {
  return Boolean(customer && typeof customer.companyName === 'string' && customer.companyName.trim());
}

/**
 * The rate for a booking: the service's own override, else the business's
 * rate for this kind of customer (homes or businesses), else the platform default.
 */
function vatRateFor(service, business, customer) {
  const own = service && Number.isInteger(service.vatRateBps) ? service.vatRateBps : null;
  if (own !== null) return own;
  if (isBusinessCustomer(customer)) {
    if (business && Number.isInteger(business.vatRateBusinessBps)) return business.vatRateBusinessBps;
    return envRate('DEFAULT_BUSINESS_VAT_RATE_BPS', DEFAULT_BUSINESS_VAT_RATE_BPS);
  }
  if (business && Number.isInteger(business.vatRateBps)) return business.vatRateBps;
  return envRate('DEFAULT_VAT_RATE_BPS', DEFAULT_VAT_RATE_BPS);
}

/** Splits a gross amount into net + VAT. net + vat === gross always (rounding goes to VAT). */
function splitGross(grossCents, rateBps) {
  const gross = Math.round(grossCents || 0);
  const net = Math.round((gross * 10000) / (10000 + rateBps));
  return { netCents: net, vatCents: gross - net, grossCents: gross, vatRateBps: rateBps };
}

module.exports = { DEFAULT_VAT_RATE_BPS, DEFAULT_BUSINESS_VAT_RATE_BPS, isBusinessCustomer, vatRateFor, splitGross };
