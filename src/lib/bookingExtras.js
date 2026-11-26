/**
 * Adding extras (add-ons) to a booking that already exists.
 *
 * Pure planning, no database: given the booking, the service's add-ons and what
 * was asked for, work out what is added, what it costs and how much longer the
 * job becomes. The service layer applies the plan.
 *
 * Rules:
 *  - Only before the job starts (REQUESTED, CONFIRMED, ASSIGNED).
 *  - Only active add-ons of this booking's own service.
 *  - Never above the add-on's maxQuantity, counting what is already booked.
 *  - Priced at the add-on's current list price. Coupons and gift cards that were
 *    applied to the original price are not recalculated.
 */
const EDITABLE_STATUSES = ['REQUESTED', 'CONFIRMED', 'ASSIGNED'];

const fail = (status, message) => {
  const err = new Error(message);
  err.status = status;
  return err;
};

const maxFor = (addOn) => Math.max(1, addOn.maxQuantity || 1);

/** What is already on the booking, by add-on id. */
function currentQuantities(booking) {
  const out = {};
  const list = Array.isArray(booking.addOns) ? booking.addOns : [];
  for (const a of list) {
    if (a && a.id) out[a.id] = (out[a.id] || 0) + Math.max(1, Math.floor(Number(a.quantity) || 1));
  }
  return out;
}

/** Add-ons the customer can still add, with how many more are allowed. */
function availableExtras(booking, serviceAddOns) {
  const have = currentQuantities(booking);
  return (serviceAddOns || [])
    .filter((a) => a.isActive !== false)
    .map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description || null,
      priceCents: a.priceCents,
      extraMinutes: a.extraMinutes || 0,
      alreadyBooked: have[a.id] || 0,
      canAdd: Math.max(0, maxFor(a) - (have[a.id] || 0)),
    }))
    .filter((a) => a.canAdd > 0);
}

/**
 * @param {object} booking  needs status, addOns (snapshot), quotedPriceCents
 * @param {Array}  serviceAddOns  the booking's service's add-ons
 * @param {object} requested  { [addOnId]: quantity to ADD }
 */
function planExtras(booking, serviceAddOns, requested) {
  if (!EDITABLE_STATUSES.includes(booking.status)) {
    throw fail(422, `Extras can only be added before the job starts (this booking is ${booking.status})`);
  }
  const wanted = Object.entries(requested && typeof requested === 'object' && !Array.isArray(requested) ? requested : {})
    .map(([id, q]) => [id, Math.floor(Number(q))])
    .filter(([, q]) => Number.isFinite(q) && q > 0);
  if (wanted.length === 0) throw fail(422, 'Choose at least one extra to add');

  const byId = new Map((serviceAddOns || []).map((a) => [a.id, a]));
  const have = currentQuantities(booking);
  const added = [];
  for (const [id, quantity] of wanted) {
    const addOn = byId.get(id);
    if (!addOn || addOn.isActive === false) throw fail(422, 'One of the extras is not available for this service');
    const room = maxFor(addOn) - (have[id] || 0);
    if (quantity > room) {
      throw fail(422, room <= 0 ? `"${addOn.name}" is already on this booking` : `You can add at most ${room} more of "${addOn.name}"`);
    }
    added.push({ id: addOn.id, name: addOn.name, priceCents: addOn.priceCents, extraMinutes: addOn.extraMinutes || 0, quantity });
  }

  const addedCents = added.reduce((s, a) => s + (a.priceCents || 0) * a.quantity, 0);
  const addedMinutes = added.reduce((s, a) => s + (a.extraMinutes || 0) * a.quantity, 0);

  // Merge into the stored snapshot: same id adds to its quantity, new ids are appended.
  const merged = (Array.isArray(booking.addOns) ? booking.addOns : []).map((a) => ({ ...a, quantity: Math.max(1, Math.floor(Number(a.quantity) || 1)) }));
  for (const a of added) {
    const row = merged.find((m) => m.id === a.id);
    if (row) row.quantity += a.quantity;
    else merged.push({ ...a });
  }

  return { added, addedCents, addedMinutes, addOns: merged };
}

module.exports = { EDITABLE_STATUSES, currentQuantities, availableExtras, planExtras };
