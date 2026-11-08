const { createItemSchema, updateItemSchema } = require('../src/modules/inventory/inventory.validation');

test('a blank SKU becomes null instead of an empty string', () => {
  expect(createItemSchema.parse({ name: 'Mop', sku: '  ' }).sku).toBeNull();
  expect(updateItemSchema.parse({ sku: '' }).sku).toBeNull();
});

test('an omitted SKU stays omitted on update, and a real one is trimmed', () => {
  expect('sku' in updateItemSchema.parse({ name: 'Mop' })).toBe(false);
  expect(updateItemSchema.parse({ sku: ' AB-1 ' }).sku).toBe('AB-1');
});

test('optional numbers can be cleared with null', () => {
  expect(updateItemSchema.parse({ reorderPoint: null }).reorderPoint).toBeNull();
});
