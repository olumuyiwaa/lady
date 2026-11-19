jest.mock('../src/config/database.js', () => ({ propertyField: { findMany: jest.fn() } }));
const pp = require('../src/lib/propertyPricing');
const { addOnQuantity } = require('../src/lib/pricing');

const count = { id: 't', label: 'Toilets', type: 'COUNT', unitPriceCents: 500, unitMinutes: 5, minValue: 0, maxValue: 5, defaultValue: 1, required: true, serviceIds: [], sortOrder: 0, isActive: true };
const choice = {
  id: 'c', label: 'Cleanliness', type: 'CHOICE', required: true, serviceIds: [], sortOrder: 1, isActive: true,
  options: [{ label: 'Clean', priceCents: 0, extraMinutes: 0 }, { label: 'Dirty', priceCents: 9000, extraMinutes: 60 }],
};

describe('property pricing', () => {
  test('prices counts per unit and choices per option', () => {
    const r = pp.resolve([count, choice], 's', { t: 2, c: 'Dirty' });
    expect(r.totalCents).toBe(10000);
    expect(r.extraMinutes).toBe(70);
    expect(r.items.map((i) => i.value)).toEqual([2, 'Dirty']);
  });
  test('rejects out-of-range, missing and unknown answers', () => {
    expect(() => pp.resolve([count], 's', { t: 9 })).toThrow(/from 0 to 5/);
    expect(() => pp.resolve([count, choice], 's', { t: 1 })).toThrow(/complete: Cleanliness/);
    expect(() => pp.resolve([choice], 's', { c: 'Nope' })).toThrow(/Invalid choice/);
  });
  test('an optional unanswered field is skipped', () => {
    expect(pp.resolve([{ ...count, required: false }], 's', {}).items).toEqual([]);
  });
  test('lenient mode falls back to defaults', () => {
    const r = pp.resolve([count, choice], 's', { t: 99 }, { lenient: true });
    expect(r.items.map((i) => i.value)).toEqual([1, 'Clean']);
  });
  test('fields for other services and inactive fields are ignored', () => {
    const fields = [{ ...count, serviceIds: ['other'] }, { ...choice, isActive: false }];
    expect(pp.resolve(fields, 's', {}).items).toEqual([]);
  });
});

describe('add-on quantity', () => {
  const a = { id: 'a', maxQuantity: 3 };
  test('defaults to 1 when picked by id, 0 otherwise', () => {
    expect(addOnQuantity(a, ['a'])).toBe(1);
    expect(addOnQuantity(a, [])).toBe(0);
  });
  test('uses the requested quantity, capped at maxQuantity', () => {
    expect(addOnQuantity(a, [], { a: 2 })).toBe(2);
    expect(addOnQuantity(a, [], { a: 99 })).toBe(3);
    expect(addOnQuantity(a, ['a'], { a: 0 })).toBe(0);
    expect(addOnQuantity(a, [], { a: -4 })).toBe(0);
  });
});

describe('partial (live preview) mode', () => {
  test('skips unanswered required fields but still rejects bad answers', () => {
    const r = pp.resolve([count, choice], 's', { t: 2 }, { partial: true });
    expect(r.items.map((i) => i.fieldId)).toEqual(['t']);
    expect(() => pp.resolve([count], 's', { t: 99 }, { partial: true })).toThrow(/from 0 to 5/);
  });
});
