jest.mock('../src/config/database.js', () => ({
  service: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  serviceAddOn: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
}));
jest.mock('../src/utils/audit', () => ({ audit: jest.fn() }));
jest.mock('../src/lib/storefrontRevalidate', () => ({ revalidateStorefront: jest.fn() }));

const prisma = require('../src/config/database.js');
const svc = require('../src/modules/services/services.service');

beforeEach(() => {
  jest.clearAllMocks();
  prisma.service.findFirst.mockResolvedValue({ id: 's1', businessId: 'biz', addOns: [] });
  prisma.service.update.mockImplementation(async ({ data }) => ({ id: 's1', ...data }));
  prisma.service.create.mockImplementation(async ({ data }) => ({ id: 's2', ...data }));
  prisma.serviceAddOn.findFirst.mockResolvedValue({ id: 'a1', serviceId: 's1' });
  prisma.serviceAddOn.update.mockImplementation(async ({ data }) => ({ id: 'a1', ...data }));
  prisma.serviceAddOn.create.mockImplementation(async ({ data }) => ({ id: 'a2', ...data }));
});

describe('editing a service', () => {
  test('every editable field can be changed, and only those', async () => {
    const r = await svc.updateService('biz', 's1', {
      name: '  Deep Clean ', description: 'All rooms', pricingModel: 'HOURLY', basePriceCents: 4500, estimatedMinutes: 180, isActive: false, vatRateBps: 900,
      businessId: 'other', id: 'evil',
    });
    expect(prisma.service.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { name: 'Deep Clean', description: 'All rooms', pricingModel: 'HOURLY', basePriceCents: 4500, estimatedMinutes: 180, isActive: false, vatRateBps: 900 },
    });
    expect(r.businessId).toBeUndefined();
  });

  test('a partial edit sends only what changed; the VAT override can be cleared with null', async () => {
    await svc.updateService('biz', 's1', { basePriceCents: 5000 });
    expect(prisma.service.update.mock.calls[0][0].data).toEqual({ basePriceCents: 5000 });
    await svc.updateService('biz', 's1', { vatRateBps: null });
    expect(prisma.service.update.mock.calls[1][0].data).toEqual({ vatRateBps: null });
  });

  test.each([
    [{ name: '   ' }, /name/],
    [{ name: 'x'.repeat(121) }, /name/],
    [{ basePriceCents: -1 }, /basePriceCents/],
    [{ basePriceCents: 12.5 }, /basePriceCents/],
    [{ basePriceCents: '' }, /basePriceCents/],
    [{ estimatedMinutes: 0 }, /estimatedMinutes/],
    [{ estimatedMinutes: 2000 }, /estimatedMinutes/],
    [{ pricingModel: 'PER_HOUSE' }, /pricingModel/],
    [{ isActive: 'no' }, /isActive/],
    [{ vatRateBps: 5000 }, /vatRateBps/],
    [{}, /Nothing to update/],
    [{ businessId: 'other' }, /Nothing to update/],
  ])('rejects %j', async (patch, msg) => {
    await expect(svc.updateService('biz', 's1', patch)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(msg) });
    expect(prisma.service.update).not.toHaveBeenCalled();
  });

  test('another business\'s service is not found', async () => {
    prisma.service.findFirst.mockResolvedValue(null);
    await expect(svc.updateService('biz', 'sX', { name: 'x' })).rejects.toMatchObject({ status: 404 });
    expect(prisma.service.findFirst.mock.calls[0][0].where).toEqual({ id: 'sX', businessId: 'biz' });
  });
});

describe('creating a service', () => {
  test('needs a name, a price and a duration', async () => {
    await expect(svc.createService('biz', { name: 'x', basePriceCents: 100 })).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/estimatedMinutes/) });
    const r = await svc.createService('biz', { name: 'Standard', basePriceCents: 6000, estimatedMinutes: 90 });
    expect(r).toMatchObject({ name: 'Standard', basePriceCents: 6000, estimatedMinutes: 90, businessId: 'biz' });
  });
});

describe('editing add-ons', () => {
  test('name, price and minutes can be changed', async () => {
    await svc.updateAddOn('biz', 's1', 'a1', { name: ' Inside oven ', priceCents: 1500, extraMinutes: 20, serviceId: 'x' });
    expect(prisma.serviceAddOn.update).toHaveBeenCalledWith({ where: { id: 'a1' }, data: { name: 'Inside oven', priceCents: 1500, extraMinutes: 20 } });
  });
  test.each([[{ priceCents: -5 }], [{ extraMinutes: 1.5 }], [{ name: '' }], [{}]])('rejects %j', async (patch) => {
    await expect(svc.updateAddOn('biz', 's1', 'a1', patch)).rejects.toMatchObject({ status: 422 });
  });
  test('adding validates too', async () => {
    await expect(svc.addAddOn('biz', 's1', { name: '', priceCents: 1 })).rejects.toMatchObject({ status: 422 });
    const r = await svc.addAddOn('biz', 's1', { name: 'Windows', priceCents: 900 });
    expect(r).toMatchObject({ name: 'Windows', priceCents: 900, extraMinutes: 0 });
  });
});

describe('add-on marketplace fields', () => {
  beforeEach(() => {
    prisma.service.findFirst.mockResolvedValue({ id: 's1', businessId: 'biz', addOns: [] });
    prisma.serviceAddOn.create.mockImplementation(async ({ data }) => ({ id: 'a1', ...data }));
    prisma.serviceAddOn.findFirst.mockResolvedValue({ id: 'a1', serviceId: 's1' });
    prisma.serviceAddOn.update.mockImplementation(async ({ data }) => ({ id: 'a1', ...data }));
  });

  test('a new extra is offered, not pinned, and unordered unless said otherwise', async () => {
    const r = await svc.addAddOn('biz', 's1', { name: 'Oven', priceCents: 2500 });
    expect(r).toMatchObject({ isActive: true, featured: false, sortOrder: 0, description: null });
  });

  test('description, pin, visibility and order can be set and are validated', async () => {
    const r = await svc.addAddOn('biz', 's1', { name: 'Oven', description: '  Inside and racks  ', featured: true, isActive: false, sortOrder: 3 });
    expect(r).toMatchObject({ description: 'Inside and racks', featured: true, isActive: false, sortOrder: 3 });
    await expect(svc.addAddOn('biz', 's1', { name: 'Oven', description: 'x'.repeat(301) })).rejects.toMatchObject({ status: 422 });
    await expect(svc.updateAddOn('biz', 's1', 'a1', { featured: 'yes' })).rejects.toMatchObject({ status: 422 });
    await expect(svc.updateAddOn('biz', 's1', 'a1', { isActive: 1 })).rejects.toMatchObject({ status: 422 });
  });

  test('an empty description clears it', async () => {
    const r = await svc.updateAddOn('biz', 's1', 'a1', { description: '' });
    expect(r.description).toBeNull();
  });
});
