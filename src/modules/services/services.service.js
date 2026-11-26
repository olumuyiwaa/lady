const prisma = require('../../config/database');
const { revalidateStorefront } = require('../../lib/storefrontRevalidate');
const { audit } = require('../../utils/audit');
const { pick } = require('../../utils/pick');

const SERVICE_FIELDS = ['name', 'description', 'pricingModel', 'basePriceCents', 'estimatedMinutes', 'isActive', 'vatRateBps'];
const ADDON_FIELDS = ['name', 'priceCents', 'extraMinutes', 'maxQuantity', 'description', 'isActive', 'featured', 'sortOrder'];

const PRICING_MODELS = ['FLAT', 'PER_SQFT', 'PER_ROOM', 'HOURLY'];

function invalid(message) {
  const err = new Error(message);
  err.status = 422;
  return err;
}

const wholeNumber = (v, min, max, label) => {
  const n = Number(v);
  if (v === '' || v === null || !Number.isInteger(n) || n < min || n > max) throw invalid(`${label} must be a whole number between ${min} and ${max}`);
  return n;
};

/**
 * Checks and tidies the editable fields of a service. With `required`, name, price and
 * duration must be present (create); otherwise only the fields sent are checked (edit).
 * Editing never touches bookings or invoices already made: they keep the price they were
 * quoted, and invoice lines are snapshots.
 */
function validateServiceFields(data, { required = false } = {}) {
  const out = { ...data };
  if (required) {
    for (const k of ['name', 'basePriceCents', 'estimatedMinutes']) {
      if (out[k] === undefined || out[k] === null || out[k] === '') throw invalid(`${k} is required`);
    }
  }
  if ('name' in out) {
    const name = typeof out.name === 'string' ? out.name.trim() : '';
    if (!name || name.length > 120) throw invalid('name must be 1 to 120 characters');
    out.name = name;
  }
  if ('description' in out) {
    if (out.description === null || out.description === '') out.description = null;
    else if (typeof out.description !== 'string' || out.description.length > 2000) throw invalid('description must be text of at most 2000 characters');
    else out.description = out.description.trim();
  }
  if ('pricingModel' in out && !PRICING_MODELS.includes(out.pricingModel)) throw invalid(`pricingModel must be one of ${PRICING_MODELS.join(', ')}`);
  if ('basePriceCents' in out) out.basePriceCents = wholeNumber(out.basePriceCents, 0, 10_000_000, 'basePriceCents');
  if ('estimatedMinutes' in out) out.estimatedMinutes = wholeNumber(out.estimatedMinutes, 5, 1440, 'estimatedMinutes');
  if ('isActive' in out && typeof out.isActive !== 'boolean') throw invalid('isActive must be true or false');
  return out;
}

function validateAddOnFields(data, { required = false } = {}) {
  const out = { ...data };
  if (required && (typeof out.name !== 'string' || !out.name.trim())) throw invalid('name is required');
  if ('name' in out) {
    const name = typeof out.name === 'string' ? out.name.trim() : '';
    if (!name || name.length > 120) throw invalid('name must be 1 to 120 characters');
    out.name = name;
  }
  if ('priceCents' in out) out.priceCents = wholeNumber(out.priceCents, 0, 10_000_000, 'priceCents');
  if ('extraMinutes' in out) out.extraMinutes = wholeNumber(out.extraMinutes, 0, 1440, 'extraMinutes');
  if ('maxQuantity' in out) out.maxQuantity = wholeNumber(out.maxQuantity, 1, 50, 'maxQuantity');
  if ('description' in out) {
    if (out.description === null || out.description === '') out.description = null;
    else if (typeof out.description !== 'string' || out.description.length > 300) throw invalid('description must be text of at most 300 characters');
    else out.description = out.description.trim();
  }
  for (const k of ['isActive', 'featured']) {
    if (k in out && typeof out[k] !== 'boolean') throw invalid(`${k} must be true or false`);
  }
  if ('sortOrder' in out) out.sortOrder = wholeNumber(out.sortOrder, -1000, 1000, 'sortOrder');
  return out;
}

/** null clears the override (use the business default); otherwise a whole number of basis points. */
function assertVatRate(data) {
  if (!('vatRateBps' in data) || data.vatRateBps === null) return;
  const n = Number(data.vatRateBps);
  if (!Number.isInteger(n) || n < 0 || n > 3000) {
    const err = new Error('vatRateBps must be a whole number of basis points between 0 and 3000 (2100 = 21%)');
    err.status = 422;
    throw err;
  }
  data.vatRateBps = n;
}

async function listServices(businessId) {
  // Dashboard listing intentionally includes inactive services too — a
  // business needs to see and re-enable something it turned off. The
  // public widget/storefront (widget.service.js) does its own
  // isActive-only filtering for customer-facing listings.
  return prisma.service.findMany({ where: { businessId }, include: { addOns: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] } }, orderBy: { createdAt: 'desc' } });
}

async function createService(businessId, payload) {
  const fields = validateServiceFields(pick(payload, SERVICE_FIELDS), { required: true });
  assertVatRate(fields);
  const created = await prisma.service.create({ data: { ...fields, businessId } });
  await audit({ businessId, action: 'SERVICE_CREATED', entityType: 'Service', entityId: created.id });
  void revalidateStorefront(businessId);
  return created;
}

async function getService(businessId, id) {
  const s = await prisma.service.findFirst({ where: { id, businessId }, include: { addOns: true } });
  if (!s) {
    const err = new Error('Service not found');
    err.status = 404;
    throw err;
  }
  return s;
}

async function updateService(businessId, id, patch) {
  await getService(businessId, id);
  const data = validateServiceFields(pick(patch, SERVICE_FIELDS));
  if (Object.keys(data).length === 0) throw invalid('Nothing to update');
  assertVatRate(data);
  const updated = await prisma.service.update({ where: { id }, data });
  await audit({ businessId, action: 'SERVICE_UPDATED', entityType: 'Service', entityId: id, metadata: data });
  void revalidateStorefront(businessId);
  return updated;
}

async function deleteService(businessId, id) {
  await getService(businessId, id);

  const [recurringCount, bookingCount, waitlistCount] = await Promise.all([
    prisma.recurringSchedule.count({ where: { serviceId: id } }),
    prisma.booking.count({ where: { serviceId: id } }),
    prisma.waitlistEntry.count({ where: { serviceId: id } }),
  ]);

  if (recurringCount > 0 || bookingCount > 0) {
    const err = new Error(
        'This service cannot be deleted because it is used by existing bookings or recurring schedules. Deactivate it instead, or cancel those schedules first.'
    );
    err.status = 409;
    err.code = 'SERVICE_IN_USE';
    err.details = { recurringCount, bookingCount, waitlistCount };
    throw err;
  }

  // Safe to hard-delete; add-ons cascade. Clear optional waitlist FKs if any.
  if (waitlistCount > 0) {
    await prisma.waitlistEntry.updateMany({
      where: { serviceId: id },
      data: { serviceId: null },
    });
  }

  await prisma.service.delete({ where: { id } });
  void revalidateStorefront(businessId);
  await audit({ businessId, action: 'SERVICE_DELETED', entityType: 'Service', entityId: id });
}

// ------------------------------------------------------------------
// Add-ons — there was previously no way to manage these via the API at
// all (createService/updateService only ever wrote scalar Service
// fields), even though the pricing engine and booking/widget flows both
// fully support add-ons. These close that gap.
// ------------------------------------------------------------------

async function addAddOn(businessId, serviceId, payload) {
  await getService(businessId, serviceId); // 404s if not found / wrong business
  const { name, priceCents, extraMinutes, maxQuantity, description, isActive, featured, sortOrder } = validateAddOnFields(pick(payload, ADDON_FIELDS), { required: true });
  const addOn = await prisma.serviceAddOn.create({
    data: {
      serviceId, name, priceCents: priceCents || 0, extraMinutes: extraMinutes || 0, maxQuantity: maxQuantity || 1,
      description: description || null, isActive: isActive !== false, featured: featured === true, sortOrder: sortOrder || 0,
    },
  });
  await audit({ businessId, action: 'SERVICE_ADDON_CREATED', entityType: 'ServiceAddOn', entityId: addOn.id, metadata: { serviceId, name } });
  void revalidateStorefront(businessId);
  return addOn;
}

async function updateAddOn(businessId, serviceId, addOnId, patch) {
  await getService(businessId, serviceId);
  const existing = await prisma.serviceAddOn.findFirst({ where: { id: addOnId, serviceId } });
  if (!existing) {
    const err = new Error('Add-on not found for this service');
    err.status = 404;
    throw err;
  }
  const data = validateAddOnFields(pick(patch, ADDON_FIELDS));
  if (Object.keys(data).length === 0) throw invalid('Nothing to update');
  const updated = await prisma.serviceAddOn.update({ where: { id: addOnId }, data });
  await audit({ businessId, action: 'SERVICE_ADDON_UPDATED', entityType: 'ServiceAddOn', entityId: addOnId, metadata: data });
  void revalidateStorefront(businessId);
  return updated;
}

async function deleteAddOn(businessId, serviceId, addOnId) {
  await getService(businessId, serviceId);
  const existing = await prisma.serviceAddOn.findFirst({ where: { id: addOnId, serviceId } });
  if (!existing) {
    const err = new Error('Add-on not found for this service');
    err.status = 404;
    throw err;
  }
  await prisma.serviceAddOn.delete({ where: { id: addOnId } });
  await audit({ businessId, action: 'SERVICE_ADDON_DELETED', entityType: 'ServiceAddOn', entityId: addOnId, metadata: { serviceId } });
  void revalidateStorefront(businessId);
}

module.exports = {
  validateServiceFields,
  validateAddOnFields,
  listServices,
  createService,
  getService,
  updateService,
  deleteService,
  addAddOn,
  updateAddOn,
  deleteAddOn,
};
