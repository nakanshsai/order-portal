import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { openDb } from '../server/db.js';
import { startWithRetailer, until } from './helpers.js';

const importProducts = (admin, table) => admin('POST', '/api/admin/products/import', { table });
const importRetailers = (admin, table) => admin('POST', '/api/admin/retailers/import', { table });
const productList = async (admin) => (await admin('GET', '/api/admin/products')).body.products;

test('SAP’s product list fills in the products already here, by name and then by SAP SKU ID', async (t) => {
  const { admin, product, retailer } = await startWithRetailer(t);
  const sheet = (price) => `SAP SKU Id\tMaterial Description\tBrand\tMC\tPack Size\tPack UoM\tMRP
100001\tCAKE \tNilgiris\tCakes\t0.15\tKG\t₹${price}
100002\tPlum  cake\tNilgiris\tCakes\t5\tKg\t"1,250.50"`;
  assert.deepEqual((await importProducts(admin, sheet(45))).body, { count: 2, added: 1 });
  let list = await productList(admin);
  const cake = list.find((p) => p.id === product.CAKE);
  assert.deepEqual([cake.sku, cake.sap_sku, cake.brand, cake.category, cake.pack_size, cake.mrp, cake.unit],
    ['CAKE', '100001', 'Nilgiris', 'Cakes', '150 g', 45, 'pcs']);
  const plum = list.find((p) => p.sap_sku === '100002');
  assert.deepEqual([plum.sku, plum.pack_size, plum.mrp], ['100002', '5 kg', 1250.5], 'a new product uses its SAP code');

  assert.deepEqual((await importProducts(admin, sheet(50))).body, { count: 2, added: 0 });
  assert.deepEqual((await importProducts(admin, 'SAP SKU ID,MRP\n100001,55')).body, { count: 1, added: 0 });
  list = await productList(admin);
  assert.deepEqual([list.length, list.find((p) => p.id === product.CAKE).mrp], [4, 55]);
  const shown = (await retailer('GET', '/api/products')).body.products.find((p) => p.id === product.CAKE);
  assert.deepEqual([shown.sap_sku, shown.brand, shown.pack_size, shown.mrp], ['100001', 'Nilgiris', '150 g', 55]);

  // Two products can swap SAP codes in one go.
  assert.equal((await importProducts(admin, 'SKU,SAP SKU ID\nCAKE,100002\n100002,100001')).status, 200);
  assert.equal((await productList(admin)).find((p) => p.id === product.CAKE).sap_sku, '100002');
});

test('a product listed twice under one name takes the SAP codes in turn', async (t) => {
  const { admin } = await startWithRetailer(t);
  await admin('POST', '/api/admin/products', { sku: 'CAKE-B', name: 'Cake' });
  assert.deepEqual((await importProducts(admin, 'SAP SKU ID,Name\n1,Cake')).body, { count: 1, added: 0 });
  assert.deepEqual((await importProducts(admin, 'SAP SKU ID,Name\n1,Cake\n2,Cake\n3,Cake')).body, { count: 3, added: 1 });
  assert.deepEqual((await productList(admin)).filter((p) => p.name === 'Cake').map((p) => [p.sku, p.sap_sku]).sort(), [['3', '3'], ['CAKE', '1'], ['CAKE-B', '2']]);
});

test('a product list with a problem changes nothing, and says which row', async (t) => {
  const { admin } = await startWithRetailer(t);
  await admin('POST', '/api/admin/products', { sap_sku: '9', name: 'Cake', brand: 'Other' });
  const before = await productList(admin);
  const cases = [
    ['Name,MRP\nBiscuit,ten', 400, /^Row 2: MRP must be a price/],
    ['Name,MRP\nRusk,10', 400, /^Row 2: Rusk is new, so it needs a SAP SKU ID/],
    ['Name,MRP\nCake,10', 400, /^Row 2: 2 here are called Cake/],
    ['SAP SKU ID,Name\n7,Rusk\n7,Bun', 400, /^Row 3: 7 appears twice/],
    ['Name,Brand\nMilk,A\nmilk,B', 400, /^Row 3: MILK appears twice/],
    ['SKU,SAP SKU ID\nMILK,9', 409, /SAP SKU ID 9 is already used/],
    ['SAP SKU ID,Name\n1.00234E+17,Rusk', 400, /^Row 2: Excel has shortened/],
    ['MRP,Brand\n1,A', 400, /headings, including name or sap sku id or sku/],
  ];
  for (const [table, status, message] of cases) {
    const result = await importProducts(admin, table);
    assert.equal(result.status, status, table);
    assert.match(result.body.error, message);
  }
  assert.deepEqual(await productList(admin), before);
  assert.match((await admin('POST', '/api/admin/products', { sap_sku: '9', name: 'Bun' })).body.error, /SAP SKU ID 9 is already used|SKU code 9 is already used/);
  assert.equal((await admin('POST', '/api/admin/products', { name: 'Bun' })).status, 400);
});

test('orders keep the codes, pack size and MRP they were placed with', async (t) => {
  const { admin, order, product, sent } = await startWithRetailer(t);
  await order({ MILK: 1 }); // Before anything had an SAP code.
  await importProducts(admin, 'SKU,SAP SKU ID,Brand,Pack size,MRP\nCAKE,100001,Nilgiris,150 g,45\nMILK,100003,Aavin,1 L,60');
  const [{ id }] = (await admin('GET', '/api/admin/retailers')).body.retailers;
  await admin('PUT', `/api/admin/retailers/${id}`, { name: 'Sharma Stores Pvt Ltd', username: 'sharma', customer_code: '7001' });
  sent.length = 0;
  await order({ CAKE: 2, BISC: 3 });
  const [mail] = await until(() => sent.length && sent);
  assert.match(mail.text, /Customer code 7001/);
  assert.match(mail.text, /Cake \(100001\): 2 pcs/);
  assert.match(mail.text, /Total SKUs: 2\nTotal quantity: 5/);
  assert.match(mail.html, /100001, 150 g, MRP ₹45/);

  await admin('PUT', `/api/admin/products/${product.CAKE}`, { sku: 'CAKE', sap_sku: '100001', name: 'Cake', mrp: '50' });
  const { orders } = (await admin('GET', '/api/admin/orders')).body;
  assert.deepEqual([orders[0].customer_code, orders[0].items.find((i) => i.sku === 'CAKE').mrp], ['7001', 45]);
  const csv = (await admin('GET', '/api/admin/orders.csv')).body;
  assert.match(csv, /1002,[\d-]+,7001,Sharma Stores Pvt Ltd,New,100001,CAKE,Cake,Nilgiris,150 g,45,2,pcs,/);
  assert.match(csv, /1001,[\d-]+,7001,Sharma Stores,New,100003,MILK,Milk,/, 'an older order gets the codes SAP needs');
});

test('the customer master imports without usernames, and only makes passwords that are needed', async (t) => {
  const { admin, browser } = await startWithRetailer(t); // Codes by email are on, SMS is off.
  const sheet = `Customer Code\tCustomer Name\tMobile No\tEmail ID
7001\tSHARMA STORES\t98200 00000\tasha@sharma.test
7002\tGupta General Stores\t9811111111\tgupta@shop.test
7003\tVerma Mart\t9822222222\t`;
  const { body } = await importRetailers(admin, sheet);
  assert.deepEqual([body.count, body.added], [3, 2]);
  assert.deepEqual(body.credentials.map((c) => [c.name, c.username]), [['Verma Mart', '7003']], 'only the one who can’t get a code');
  const { retailers } = (await admin('GET', '/api/admin/retailers')).body;
  assert.equal(retailers.length, 3);
  const sharma = retailers.find((r) => r.username === 'sharma');
  assert.deepEqual([sharma.name, sharma.customer_code, sharma.has_password], ['SHARMA STORES', '7001', 1]);
  assert.equal(retailers.find((r) => r.customer_code === '7002').has_password, 0);
  assert.equal((await browser()('POST', '/api/login', { username: '9822222222', password: body.credentials[0].password })).body.retailer.name, 'Verma Mart');
  assert.deepEqual((await importRetailers(admin, sheet)).body, { count: 3, added: 0, credentials: [] });

  const taken = await admin('POST', '/api/admin/retailers', { name: 'X', customer_code: '7002', email: 'x@x.test' });
  assert.match(taken.body.error, /Customer code 7002 is already used/);
  assert.match((await admin('POST', '/api/admin/retailers', { name: 'X', phone: '98333 33333' })).body.error, /Add a password/);
  assert.equal((await admin('POST', '/api/admin/retailers', { name: 'Verma Mart', email: 'v@x.test' })).body.username, 'verma-mart');
});

test('a database from the first version keeps everything when it’s upgraded', async () => {
  const url = `file:${join(mkdtempSync(join(tmpdir(), 'orders-')), 'old.db').replaceAll('\\', '/')}`;
  const old = createClient({ url });
  await old.executeMultiple(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE products (id INTEGER PRIMARY KEY AUTOINCREMENT, sku TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE retailers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
      sku TEXT NOT NULL, name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT '', qty INTEGER NOT NULL);
    INSERT INTO settings VALUES ('signInMessage', '"Sign in with your username and password to place an order."');
    INSERT INTO products (sku, name) VALUES ('A', 'Apple'), ('B', 'Bun');
    INSERT INTO retailers (name, username, password_hash) VALUES ('One', 'one', 'x:y'), ('Two', 'two', 'x:y');
    INSERT INTO order_items (order_id, product_id, sku, name, qty) VALUES (1, 1, 'A', 'Apple', 4);`);
  old.close();

  // Two copies of the portal can start together, and starting again changes nothing.
  await Promise.all([openDb({ url }), openDb({ url })]).then((copies) => copies.forEach((copy) => copy.close()));
  const db = await openDb({ url });
  assert.deepEqual(await db.all('SELECT sku, name, sap_sku, brand, mrp FROM products'), [
    { sku: 'A', name: 'Apple', sap_sku: '', brand: '', mrp: null }, { sku: 'B', name: 'Bun', sap_sku: '', brand: '', mrp: null }]);
  assert.equal((await db.all('SELECT * FROM retailers')).length, 2);
  assert.equal((await db.get('SELECT qty FROM order_items')).qty, 4);
  await db.run(`UPDATE products SET sap_sku = '1' WHERE sku = 'A'`);
  await assert.rejects(db.run(`UPDATE products SET sap_sku = '1' WHERE sku = 'B'`), /UNIQUE/);
  const { openSettings } = await import('../server/settings.js');
  assert.equal((await openSettings(db)).values.signInMessage, 'Sign in to place an order.');
  db.close();
});

test('empty cells in an import keep what’s already saved', async (t) => {
  const { admin } = await startWithRetailer(t);
  await importProducts(admin, 'SKU,SAP SKU ID,Name,Brand,MC,Pack size,MRP,Unit\nCAKE,100001,Cake,Nilgiris,Cakes,150 g,45,pcs');
  const cake = async () => (await productList(admin)).find((p) => p.sku === 'CAKE');
  const before = await cake();
  assert.equal((await importProducts(admin, 'SKU,SAP SKU ID,Name,Brand,MC,Pack size,MRP,Unit\nCAKE,,,,,,,\nMILK,100003,,,,,60,')).status, 200);
  assert.deepEqual(await cake(), before);
  const milk = (await productList(admin)).find((p) => p.sku === 'MILK');
  assert.deepEqual([milk.name, milk.category, milk.sap_sku, milk.mrp], ['Milk', 'Dairy', '100003', 60]);

  const sharma = async () => (await admin('GET', '/api/admin/retailers')).body.retailers[0];
  const shop = await sharma();
  assert.equal((await importRetailers(admin, 'Username,Customer code,Name,Email,Phone,Address\nsharma,7001,,,,')).status, 200);
  assert.deepEqual(await sharma(), { ...shop, customer_code: '7001' });
});
