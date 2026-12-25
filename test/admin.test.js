import assert from 'node:assert/strict';
import test from 'node:test';
import { startApp, startWithRetailer } from './helpers.js';

test('importing adds new SKUs, updates existing ones, and is all or nothing', async (t) => {
  const { admin } = await startWithRetailer(t);
  const pasted = await admin('POST', '/api/admin/products/import', { table: 'sku\tname\nCAKE\tPlum cake\nRUSK\t"Rusk, large"' });
  assert.equal(pasted.body.count, 2);
  let list = (await admin('GET', '/api/admin/products')).body.products;
  const cake = list.find((p) => p.sku === 'CAKE');
  assert.deepEqual([cake.name, cake.category, cake.unit], ['Plum cake', 'Bakery', 'pcs']);
  assert.equal(list.find((p) => p.sku === 'RUSK').name, 'Rusk, large');

  const bad = await admin('POST', '/api/admin/products/import', { table: 'sku,name\nNEW1,Fine\nNEW2,' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /^Row 3: Product name is required/);
  list = (await admin('GET', '/api/admin/products')).body.products;
  assert.ok(!list.some((p) => p.sku === 'NEW1'));
});

test('duplicate SKU codes and usernames are refused', async (t) => {
  const { admin } = await startWithRetailer(t);
  assert.equal((await admin('POST', '/api/admin/products', { sku: 'cake', name: 'Again' })).status, 409);
  assert.equal((await admin('POST', '/api/admin/retailers', { name: 'B', username: 'SHARMA', password: '123456' })).status, 409);
});

test('a new password or blocking a retailer signs it out', async (t) => {
  const { admin, retailer, browser } = await startWithRetailer(t);
  const [{ id }] = (await admin('GET', '/api/admin/retailers')).body.retailers;
  const details = { name: 'Sharma Stores', username: 'sharma' };
  await admin('PUT', `/api/admin/retailers/${id}`, details);
  assert.equal((await retailer('GET', '/api/me')).status, 200);

  await admin('PUT', `/api/admin/retailers/${id}`, { ...details, password: '777888' });
  assert.equal((await retailer('GET', '/api/me')).status, 401);
  assert.equal((await retailer('POST', '/api/login', { username: 'sharma', password: '482913' })).status, 401);
  assert.equal((await retailer('POST', '/api/login', { username: 'sharma', password: '777888' })).status, 200);

  await admin('PUT', `/api/admin/retailers/${id}`, { ...details, active: false });
  assert.equal((await retailer('GET', '/api/me')).status, 401);
  assert.equal((await browser()('POST', '/api/login', { username: 'sharma', password: '777888' })).status, 401);
});

test('orders filter by date, retailer and status, and export to CSV safely', async (t) => {
  const { admin, order, db } = await startWithRetailer(t);
  await order({ CAKE: 2 }, { note: '=HYPERLINK("http://x")' });
  await order({ MILK: 3 });
  await db.run(`UPDATE orders SET order_date = '2026-01-05' WHERE id = 1`);
  await admin('PATCH', '/api/admin/orders/1', { status: 'delivered' });
  const numbers = async (query) => (await admin('GET', `/api/admin/orders?${query}`)).body.orders.map((o) => o.number);
  assert.deepEqual(await numbers(''), [1002, 1001]);
  assert.deepEqual(await numbers('from=2026-01-01&to=2026-01-05'), [1001]);
  assert.deepEqual(await numbers('status=new'), [1002]);
  assert.deepEqual(await numbers('retailer=99'), []);
  assert.equal((await admin('PATCH', '/api/admin/orders/1', { status: 'lost' })).status, 400);

  const csv = await admin('GET', '/api/admin/orders.csv?status=delivered');
  assert.match(csv.headers.get('content-disposition'), /orders\.csv/);
  assert.match(csv.body, /1001,2026-01-05,,Sharma Stores,Delivered,,CAKE,Cake,,,,2,pcs,"'=HYPERLINK/);
  assert.ok(!csv.body.includes('MILK'));
});

test('sign-in locks after repeated wrong passwords, and other websites cannot post', async (t) => {
  const { browser, admin } = await startApp(t);
  await admin('POST', '/api/admin/retailers', { name: 'A', username: 'a1', password: '123456' });
  const guess = browser();
  for (let i = 0; i < 10; i += 1) assert.equal((await guess('POST', '/api/login', { username: 'a1', password: `00000${i}` })).status, 401);
  assert.equal((await guess('POST', '/api/login', { username: 'a1', password: '123456' })).status, 429);
  const forged = await admin('POST', '/api/admin/products', { sku: 'X', name: 'X' }, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(forged.status, 403);
});
