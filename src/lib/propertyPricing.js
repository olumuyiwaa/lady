const prisma = require('../config/database');

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/** Fields shown for this service: active, and either for all services or this one. */
function applicableTo(fields, serviceId) {
  return (fields || [])
    .filter((f) => f.isActive !== false && (!f.serviceIds || f.serviceIds.length === 0 || f.serviceIds.includes(serviceId)))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

const optionsOf = (f) => (Array.isArray(f.options) ? f.options : []);

/**
 * Prices the customer's answers. `raw` is { [fieldId]: number | optionLabel }.
 * Strict (booking form): a required field with no answer, a number outside the
 * range, or an unknown choice is a 422. `partial` (live price preview) only
 * skips unanswered fields; wrong answers still fail. Lenient (recurring visits re-priced
 * from an old snapshot): bad or missing answers fall back to the default / the
 * first option, so a changed config never stops a standing booking.
 */
function resolve(fields, serviceId, raw, { lenient = false, partial = false } = {}) {
  const answers = raw && typeof raw === 'object' ? raw : {};
  const items = [];
  let totalCents = 0;
  let extraMinutes = 0;

  for (const f of applicableTo(fields, serviceId)) {
    const v = answers[f.id];
    const empty = v === undefined || v === null || v === '';

    if (f.type === 'CHOICE') {
      const opts = optionsOf(f);
      let opt = empty ? undefined : opts.find((o) => o.label === v);
      if (!opt) {
        if (!empty && !lenient) throw httpError(422, `Invalid choice for: ${f.label}`);
        if (empty && f.required && !lenient && !partial) throw httpError(422, `Please complete: ${f.label}`);
        if (!lenient) continue; // optional and unanswered
        opt = opts[0];
        if (!opt) continue;
      }
      const priceCents = Number(opt.priceCents) || 0;
      const minutes = Number(opt.extraMinutes) || 0;
      items.push({ fieldId: f.id, label: f.label, type: 'CHOICE', value: opt.label, priceCents, extraMinutes: minutes });
      totalCents += priceCents;
      extraMinutes += minutes;
      continue;
    }

    // COUNT
    let n = empty ? NaN : Number(v);
    if (!Number.isInteger(n) || n < f.minValue || n > f.maxValue) {
      if (!lenient) {
        if (empty) {
          if (f.required && !partial) throw httpError(422, `Please complete: ${f.label}`);
          continue;
        }
        throw httpError(422, `${f.label} must be a whole number from ${f.minValue} to ${f.maxValue}`);
      }
      n = Math.min(f.maxValue, Math.max(f.minValue, f.defaultValue));
    }
    const priceCents = n * (f.unitPriceCents || 0);
    const minutes = n * (f.unitMinutes || 0);
    items.push({ fieldId: f.id, label: f.label, type: 'COUNT', value: n, priceCents, extraMinutes: minutes });
    totalCents += priceCents;
    extraMinutes += minutes;
  }
  return { items, totalCents, extraMinutes };
}

async function resolveForBusiness(businessId, serviceId, raw, opts) {
  const fields = await prisma.propertyField.findMany({ where: { businessId, isActive: true } });
  return resolve(fields, serviceId, raw, opts);
}

/** { fieldId: value } from a booking's stored property snapshot. */
function answersFromSnapshot(items) {
  return Object.fromEntries((Array.isArray(items) ? items : []).map((i) => [i.fieldId, i.value]));
}

module.exports = { applicableTo, resolve, resolveForBusiness, answersFromSnapshot };
