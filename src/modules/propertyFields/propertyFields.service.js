const prisma = require('../../config/database');

const TYPES = ['COUNT', 'CHOICE'];
const MAX_FIELDS_PER_BUSINESS = 30;
const LIMITS = { label: 120, helpText: 300, option: 100, minOptions: 2, maxOptions: 20, price: 10_000_000, minutes: 1440 };

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const whole = (v, min, max, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw httpError(422, `${name} must be a whole number from ${min} to ${max}`);
  return n;
};

function cleanOptions(options) {
  const list = Array.isArray(options) ? options : [];
  const out = list.map((o) => {
    const label = o && typeof o.label === 'string' ? o.label.trim() : '';
    if (!label || label.length > LIMITS.option) throw httpError(422, `Each option needs a label (max ${LIMITS.option} characters)`);
    return {
      label,
      priceCents: whole(o.priceCents ?? 0, 0, LIMITS.price, 'Option price'),
      extraMinutes: whole(o.extraMinutes ?? 0, 0, LIMITS.minutes, 'Option extra minutes'),
    };
  });
  if (out.length < LIMITS.minOptions || out.length > LIMITS.maxOptions) throw httpError(422, `Provide ${LIMITS.minOptions} to ${LIMITS.maxOptions} options`);
  if (new Set(out.map((o) => o.label)).size !== out.length) throw httpError(422, 'Option labels must be different');
  return out;
}

async function cleanInput(businessId, input, existing) {
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const out = {};
  if (!existing || has('label')) {
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label || label.length > LIMITS.label) throw httpError(422, `label is required (max ${LIMITS.label} characters)`);
    out.label = label;
  }
  if (has('helpText')) {
    const h = input.helpText == null ? '' : String(input.helpText).trim();
    if (h.length > LIMITS.helpText) throw httpError(422, `helpText is too long (max ${LIMITS.helpText})`);
    out.helpText = h || null;
  }
  if (!existing || has('type')) {
    if (!TYPES.includes(input.type)) throw httpError(422, `type must be one of ${TYPES.join(', ')}`);
    out.type = input.type;
  }
  const type = out.type || existing.type;
  if (type === 'COUNT') {
    if (has('unitPriceCents')) out.unitPriceCents = whole(input.unitPriceCents, 0, LIMITS.price, 'unitPriceCents');
    if (has('unitMinutes')) out.unitMinutes = whole(input.unitMinutes, 0, LIMITS.minutes, 'unitMinutes');
    const min = has('minValue') ? whole(input.minValue, 0, 100, 'minValue') : (existing ? existing.minValue : 0);
    const max = has('maxValue') ? whole(input.maxValue, 0, 100, 'maxValue') : (existing ? existing.maxValue : 20);
    const def = has('defaultValue') ? whole(input.defaultValue, 0, 100, 'defaultValue') : (existing ? existing.defaultValue : 1);
    if (min > max) throw httpError(422, 'minValue cannot be above maxValue');
    if (def < min || def > max) throw httpError(422, 'defaultValue must be within the range');
    if (has('minValue') || !existing) out.minValue = min;
    if (has('maxValue') || !existing) out.maxValue = max;
    if (has('defaultValue') || !existing) out.defaultValue = def;
    if (out.type) out.options = null;
  } else if (!existing || has('options') || out.type) {
    out.options = cleanOptions(has('options') ? input.options : existing && existing.options);
  }
  if (has('required')) out.required = Boolean(input.required);
  if (has('isActive')) out.isActive = Boolean(input.isActive);
  if (has('sortOrder')) out.sortOrder = whole(input.sortOrder, 0, 1000, 'sortOrder');
  if (has('serviceIds')) {
    if (!Array.isArray(input.serviceIds) || input.serviceIds.some((s) => typeof s !== 'string')) throw httpError(422, 'serviceIds must be a list');
    const ids = [...new Set(input.serviceIds)];
    if (ids.length) {
      const count = await prisma.service.count({ where: { id: { in: ids }, businessId } });
      if (count !== ids.length) throw httpError(422, 'Unknown service');
    }
    out.serviceIds = ids;
  }
  return out;
}

const order = [{ sortOrder: 'asc' }, { createdAt: 'asc' }];

async function list(businessId) {
  return prisma.propertyField.findMany({ where: { businessId }, orderBy: order });
}

async function create(businessId, input) {
  const count = await prisma.propertyField.count({ where: { businessId } });
  if (count >= MAX_FIELDS_PER_BUSINESS) throw httpError(422, `You can add at most ${MAX_FIELDS_PER_BUSINESS} property fields`);
  const data = await cleanInput(businessId, input, null);
  if (data.sortOrder === undefined) data.sortOrder = count;
  return prisma.propertyField.create({ data: { businessId, ...data } });
}

async function update(businessId, id, input) {
  const existing = await prisma.propertyField.findFirst({ where: { id, businessId } });
  if (!existing) throw httpError(404, 'Property field not found');
  const data = await cleanInput(businessId, input, existing);
  return prisma.propertyField.update({ where: { id }, data });
}

async function remove(businessId, id) {
  const existing = await prisma.propertyField.findFirst({ where: { id, businessId } });
  if (!existing) throw httpError(404, 'Property field not found');
  await prisma.propertyField.delete({ where: { id } });
}

/** What the public booking form needs. */
async function listPublic(businessId) {
  const rows = await prisma.propertyField.findMany({ where: { businessId, isActive: true }, orderBy: order });
  return rows.map((f) => ({
    id: f.id,
    label: f.label,
    helpText: f.helpText,
    type: f.type,
    unitPriceCents: f.unitPriceCents,
    minValue: f.minValue,
    maxValue: f.maxValue,
    defaultValue: f.defaultValue,
    options: f.type === 'CHOICE' ? f.options : null,
    required: f.required,
    serviceIds: f.serviceIds,
  }));
}

module.exports = { list, create, update, remove, listPublic, cleanInput, MAX_FIELDS_PER_BUSINESS };
