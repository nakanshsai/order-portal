import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startWithRetailer, until } from './helpers.js';

test('a retailer orders cake 2, biscuit 1, milk 3 and the owner is emailed', async (t) => {
  const { order, admin, sent } = await startWithRetailer(t);
  const placed = await order({ CAKE: 2, BISC: 1, MILK: 3 }, { note: 'Before 9 am' });
  assert.equal(placed.status, 201);
  assert.equal(placed.body.order.number, 1001);

  const [mail, copy] = await until(() => sent.length === 2 && sent);
  assert.match(mail.subject, /^Order 1001 from Sharma Stores, \d{1,2} \w{3,4} \d{4}$/);
  assert.match(mail.text, /Cake \(CAKE\): 2 pcs/);
  assert.match(mail.text, /Biscuit \(BISC\): 1 pack/);
  assert.match(mail.text, /Milk \(MILK\): 3 litre/);
  assert.match(mail.text, /Note: Before 9 am/);
  assert.deepEqual([mail.to, mail.replyTo], [['owner@example.test'], ['asha@sharma.test']]);

  // The retailer gets a confirmation, and replying to it reaches the owner.
  assert.deepEqual([copy.to, copy.replyTo], [['asha@sharma.test'], ['owner@example.test']]);
  assert.match(copy.subject, /^Your BrandBridge order 1001, /);
  assert.match(copy.text, /received this order from Sharma Stores/);
  assert.match(copy.text, /Milk \(MILK\): 3 litre/);

  const saved = await until(async () => {
    const [o] = (await admin('GET', '/api/admin/orders')).body.orders;
    return o.emails.copy.status === 'sent' && o;
  });
  assert.deepEqual(saved.items.map((i) => [i.name, i.qty]), [['Biscuit', 1], ['Cake', 2], ['Milk', 3]]);
});

test('sending the same order twice saves and emails it once', async (t) => {
  const { order, admin, sent, retailer } = await startWithRetailer(t);
  const requestId = randomUUID();
  const results = await Promise.all([1, 2, 3].map(() => order({ CAKE: 1 }, { requestId })));
  assert.deepEqual([...new Set(results.map((r) => r.body.order?.number))], [1001]);
  await until(() => sent.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sent.length, 2, 'one to the owner and one to the retailer');
  assert.equal((await admin('GET', '/api/admin/orders')).body.orders.length, 1);
  assert.equal((await retailer('GET', '/api/orders')).body.orders[0].items.length, 1);
});

test('bad quantities and empty orders are refused', async (t) => {
  const { order, retailer, product, admin } = await startWithRetailer(t);
  for (const qty of [0, -1, 1.5, 10000, '2', null]) assert.equal((await order({ CAKE: qty })).status, 400, `qty ${qty}`);
  assert.equal((await order({})).status, 400);
  const line = { productId: product.CAKE, qty: 1 };
  assert.equal((await retailer('POST', '/api/orders', { requestId: randomUUID(), items: [line, line] })).status, 400);
  assert.equal((await admin('GET', '/api/admin/orders')).body.orders.length, 0);
});

test('a product hidden after the page loaded is reported, and nothing is saved', async (t) => {
  const { order, admin, product } = await startWithRetailer(t);
  await admin('POST', '/api/admin/products/bulk', { action: 'deactivate', ids: [product.MILK] });
  const result = await order({ CAKE: 1, MILK: 1 });
  assert.equal(result.status, 409);
  assert.deepEqual(result.body.unavailable, [product.MILK]);
  assert.equal((await admin('GET', '/api/admin/orders')).body.orders.length, 0);
});

test('editing a product later does not change past orders', async (t) => {
  const { order, admin, product, retailer } = await startWithRetailer(t);
  await order({ CAKE: 2 });
  await admin('PUT', `/api/admin/products/${product.CAKE}`, { sku: 'CAKE-2', name: 'Plum cake', unit: 'box' });
  const [past] = (await retailer('GET', '/api/orders')).body.orders;
  assert.deepEqual([past.items[0].sku, past.items[0].name, past.items[0].unit], ['CAKE', 'Cake', 'pcs']);
});

test('retailers see only their own orders and cannot reach admin', async (t) => {
  const { order, admin, browser } = await startWithRetailer(t);
  await order({ CAKE: 2 });
  await admin('POST', '/api/admin/retailers', { name: 'Other', username: 'other', password: '111222' });
  const other = browser();
  await other('POST', '/api/login', { username: 'OTHER', password: '111222' });
  assert.deepEqual((await other('GET', '/api/orders')).body.orders, []);
  for (const path of ['orders', 'orders.csv', 'totals', 'products', 'retailers', 'emails', 'emails/1/message', 'me', 'settings', 'products.csv', 'retailers.csv']) {
    assert.equal((await other('GET', `/api/admin/${path}`)).status, 401, path);
  }
  const stranger = browser();
  for (const path of ['products', 'orders', 'me']) assert.equal((await stranger('GET', `/api/${path}`)).status, 401, path);
});
