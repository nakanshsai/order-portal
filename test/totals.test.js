import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startWithRetailer } from './helpers.js';

test('daily totals add up each product across retailers, without cancelled orders', async (t) => {
  const { admin, order, browser, product, db } = await startWithRetailer(t);
  await admin('POST', '/api/admin/retailers', { name: 'Gupta', username: 'gupta', password: 'gupta-pass' });
  const gupta = browser();
  await gupta('POST', '/api/login', { username: 'gupta', password: 'gupta-pass' });
  const guptaOrder = (sku, qty) => gupta('POST', '/api/orders', { requestId: randomUUID(), items: [{ productId: product[sku], qty }] });

  await order({ CAKE: 2, MILK: 3 });
  await order({ CAKE: 1 });
  await guptaOrder('CAKE', 5);
  await guptaOrder('BISC', 99);
  await admin('PATCH', '/api/admin/orders/4', { status: 'cancelled' });

  const { today } = (await admin('GET', '/api/admin/me')).body;
  const totals = async (date = '') => (await admin('GET', `/api/admin/totals?date=${date}`)).body;
  const day = await totals();
  assert.deepEqual([day.date, day.orders, day.retailers], [today, 3, 2]);
  assert.deepEqual(day.products.map((p) => [p.name, p.qty, p.unit]), [['Cake', 8, 'pcs'], ['Milk', 3, 'litre']]);
  assert.deepEqual(day.products[0].retailers, [{ name: 'Sharma Stores', qty: 3 }, { name: 'Gupta', qty: 5 }]);

  // A unit changed during the day stays on its own line instead of being added in.
  await admin('PUT', `/api/admin/products/${product.CAKE}`, { sku: 'CAKE', name: 'Cake', category: 'Bakery', unit: 'box' });
  await order({ CAKE: 1 });
  assert.deepEqual((await totals()).products.slice(0, 2).map((p) => [p.qty, p.unit]), [[8, 'pcs'], [1, 'box']]);

  await db.run(`UPDATE orders SET order_date = '2026-01-05' WHERE id = 1`);
  assert.deepEqual((await totals('2026-01-05')).products.map((p) => p.qty), [2, 3]);
  assert.deepEqual((await totals('2020-01-01')).products, []);
  assert.equal((await admin('GET', '/api/admin/totals?date=yesterday')).status, 400);
});

test('a SKU can be switched off and on without touching its details', async (t) => {
  const { admin, retailer, product } = await startWithRetailer(t);
  const names = async () => (await retailer('GET', '/api/products')).body.products.map((p) => p.name);
  const set = (active) => admin('POST', '/api/admin/products/bulk', { action: active ? 'activate' : 'deactivate', ids: [product.MILK] });
  assert.equal((await set(false)).status, 200);
  assert.deepEqual(await names(), ['Biscuit', 'Cake']);
  await admin('PUT', `/api/admin/products/${product.MILK}`, { sku: 'MILK', name: 'Full cream milk', category: 'Dairy' });
  assert.deepEqual(await names(), ['Biscuit', 'Cake'], 'editing keeps it off');
  await set(true);
  assert.deepEqual(await names(), ['Biscuit', 'Cake', 'Full cream milk']);
});
