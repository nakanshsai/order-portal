import assert from 'node:assert/strict';
import test from 'node:test';
import { startWithRetailer } from './helpers.js';

const importList = (admin, table) => admin('POST', '/api/admin/products/import', { table });

test('a downloaded product list can be edited and imported, including new SKU codes', async (t) => {
  const { admin, order, retailer, product } = await startWithRetailer(t);
  await order({ CAKE: 2 });
  await admin('POST', '/api/admin/products', { sku: 'ODD', name: '=1+1', category: '', unit: '' });
  const file = (await admin('GET', '/api/admin/products.csv')).body;
  assert.match(file, /SKU,New SKU,SAP SKU ID,Name,Brand,Category,Pack size,MRP,Unit,Active/);
  assert.match(file, /'=1\+1/, 'safe to open in Excel');

  // Two products swap codes, one is renamed and switched off, and one row is new.
  const edited = `${file.replace('CAKE,,,Cake', 'CAKE,MILK,,Cake').replace('MILK,,,Milk', 'MILK,CAKE,,Milk')
    .replace('BISC,,,Biscuit,,Bakery,,,pack,Yes', 'BISC,890123,,Rich biscuit,,Bakery,,,pack,No')}RUSK,,,Rusk,,Bakery,,,pack,\r\n`;
  assert.equal((await importList(admin, edited)).body.count, 5);
  const check = async () => {
    const { products } = (await admin('GET', '/api/admin/products')).body;
    const byId = new Map(products.map((p) => [p.id, p]));
    assert.equal(products.length, 5);
    assert.deepEqual([byId.get(product.CAKE).sku, byId.get(product.MILK).sku], ['MILK', 'CAKE']);
    const { sku, name, active } = byId.get(product.BISC);
    assert.deepEqual([sku, name, active], ['890123', 'Rich biscuit', 0]);
    assert.ok(products.some((p) => p.name === '=1+1'));
    assert.equal(products.find((p) => p.sku === 'RUSK').active, 1);
  };
  await check();
  assert.equal((await retailer('GET', '/api/orders')).body.orders[0].items[0].sku, 'CAKE', 'past orders keep their code');

  const taken = await importList(admin, 'SKU,New SKU,Name\nRUSK,890123,Rusk');
  assert.equal(taken.status, 409);
  assert.match(taken.body.error, /890123 is already used/);
  assert.match((await importList(admin, 'SKU,Name,Active\nRUSK,Rusk,maybe')).body.error, /^Row 2: Active must be Yes or No/);
  await check();
});

test('importing a list of new codes twice changes nothing the second time', async (t) => {
  const { admin } = await startWithRetailer(t);
  const list = 'SKU,New SKU,Name\nCAKE,890001,Cake';
  await importList(admin, list);
  await importList(admin, list);
  const { products } = (await admin('GET', '/api/admin/products')).body;
  assert.deepEqual(products.map((p) => p.sku).sort(), ['890001', 'BISC', 'MILK']);
  assert.equal(products.find((p) => p.sku === '890001').category, 'Bakery');
});

test('products can be deleted together, and past orders and totals keep them', async (t) => {
  const { admin, order, retailer, product } = await startWithRetailer(t);
  await order({ CAKE: 2, MILK: 1 });
  const bulk = (action, ids) => admin('POST', '/api/admin/products/bulk', { action, ids });
  assert.equal((await bulk('explode', [product.CAKE])).status, 400);
  assert.equal((await bulk('delete', [])).status, 400);
  assert.equal((await bulk('delete', [product.CAKE, product.MILK])).body.count, 2);
  assert.deepEqual((await retailer('GET', '/api/products')).body.products.map((p) => p.sku), ['BISC']);
  assert.deepEqual((await retailer('GET', '/api/orders')).body.orders[0].items.map((i) => i.name), ['Cake', 'Milk']);
  assert.deepEqual((await admin('GET', '/api/admin/totals')).body.products.map((p) => p.qty), [2, 1]);
});

test('retailers can be downloaded, blocked by import and deleted', async (t) => {
  const { admin, order, retailer } = await startWithRetailer(t);
  await order({ CAKE: 2 });
  const file = (await admin('GET', '/api/admin/retailers.csv')).body;
  assert.match(file, /Name,Customer code,Username,Email,Phone,Address,Active,Sold-to party,Plant code,Cut-off time,Store type,SO name,SFA store code,Nilgiris plant code\r\nSharma Stores,,sharma,asha@sharma\.test,98200 00000,,Yes/);
  const same = await admin('POST', '/api/admin/retailers/import', { table: file });
  assert.deepEqual(same.body, { count: 1, added: 0, credentials: [] });
  assert.equal((await retailer('GET', '/api/me')).status, 200);
  await admin('POST', '/api/admin/retailers/import', { table: file.replace(',Yes', ',No') });
  assert.equal((await retailer('GET', '/api/me')).status, 401);

  const [{ id }] = (await admin('GET', '/api/admin/retailers')).body.retailers;
  assert.equal((await admin('DELETE', `/api/admin/retailers/${id}`)).status, 200);
  assert.equal((await admin('DELETE', `/api/admin/retailers/${id}`)).status, 404);
  assert.equal((await retailer('POST', '/api/login', { username: 'sharma', password: '482913' })).status, 401);
  assert.equal((await admin('GET', '/api/admin/orders')).body.orders[0].retailer_name, 'Sharma Stores');
  const copy = await admin('POST', '/api/admin/orders/1/email', { kind: 'copy' });
  assert.match(copy.body.error, /has been deleted/);
});
