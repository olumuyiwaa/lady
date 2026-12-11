/**
 * The look of a business's emails (name, logo, colour), cached briefly so a
 * burst of reminders is one lookup, not hundreds. Never throws: an email without
 * branding is better than no email.
 */
const prisma = require('../config/database');
const { getPublicUrl } = require('../config/storage');

const TTL_MS = 5 * 60 * 1000;
const cache = new Map();

async function emailBrand(businessId) {
  if (!businessId) return {};
  const hit = cache.get(businessId);
  if (hit && hit.at > Date.now()) return hit.brand;
  try {
    const biz = await prisma.business.findUnique({
      where: { id: businessId },
      select: { name: true, branding: { select: { logoKey: true, primaryColor: true } } },
    });
    const brand = biz
      ? { name: biz.name, logoUrl: biz.branding && biz.branding.logoKey ? getPublicUrl(biz.branding.logoKey) : null, color: biz.branding && biz.branding.primaryColor }
      : {};
    cache.set(businessId, { at: Date.now() + TTL_MS, brand });
    return brand;
  } catch {
    return {};
  }
}

module.exports = { emailBrand, _clear: () => cache.clear() };
