import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { databaseProblem, openDb } from '../server/db.js';
import { startWithRetailer } from './helpers.js';

const down = () => Object.assign(new TypeError('fetch failed'), { cause: new Error('socket hang up') });
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });

test('a short database hiccup isn’t noticed', async (t) => {
  const { retailer, order, admin, fault } = await startWithRetailer(t);
  Object.assign(fault, { error: down(), times: 2 });
  assert.equal((await retailer('GET', '/api/products')).status, 200);
  Object.assign(fault, { error: refused(), times: 1 });
  assert.equal((await order({ CAKE: 1 })).status, 201);
  fault.error = null;
  assert.equal((await admin('GET', '/api/admin/orders')).body.orders.length, 1);
});

test('while the database is down people are told so, and it all works again afterwards', async (t) => {
  const { retailer, admin, order, browser, fault, base } = await startWithRetailer(t);
  Object.assign(fault, { error: down(), times: Infinity });
  const [products, login, placed, orders] = await Promise.all([
    retailer('GET', '/api/products'), browser()('POST', '/api/login', { username: 'sharma', password: '482913' }),
    order({ CAKE: 1 }), admin('GET', '/api/admin/orders'),
  ]);
  for (const { status, body, headers } of [products, login, placed, orders]) {
    assert.deepEqual([status, body.code, headers.get('retry-after')], [503, 'SYS-02', '30']);
    assert.doesNotMatch(body.error, /fetch failed/);
  }
  // The page itself and its settings don't need the database.
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/api/config`)).status, 200);
  fault.error = null;
  assert.equal((await order({ CAKE: 1 })).status, 201);
});

test('an order that was saved but whose answer got lost is not placed twice', async (t) => {
  const { order, admin, fault, sent, mailer } = await startWithRetailer(t);
  const requestId = randomUUID();
  Object.assign(fault, { error: down(), times: 1, on: 'batch', after: true });
  const lost = await order({ CAKE: 2 }, { requestId });
  assert.deepEqual([lost.status, lost.body.code], [503, 'SYS-02']);
  fault.error = null;
  const [saved] = (await admin('GET', '/api/admin/orders')).body.orders;
  assert.equal(saved.items[0].qty, 2, 'it had been saved after all');

  const again = await order({ CAKE: 2 }, { requestId });
  assert.deepEqual([again.status, again.body.order.number], [200, saved.number]);
  assert.equal((await admin('GET', '/api/admin/orders')).body.orders.length, 1);
  await mailer.retryDue();
  assert.equal(sent.length, 2, 'its emails still go out, once each');
});

test('a changed slip after a lost answer asks before placing a second order', async (t) => {
  const { order, admin } = await startWithRetailer(t);
  const first = randomUUID();
  const { number } = (await order({ CAKE: 2 }, { requestId: first })).body.order;
  const changed = await order({ CAKE: 3 }, { earlier: first });
  assert.deepEqual([changed.status, changed.body.code, changed.body.placed], [409, 'ORD-07', number]);
  assert.match(changed.body.error, new RegExp(`order ${number}`));
  assert.equal((await admin('GET', '/api/admin/orders')).body.orders.length, 1);
  assert.equal((await order({ CAKE: 3 })).status, 201, 'choosing it again places it');
  assert.equal((await order({ CAKE: 1 }, { earlier: randomUUID() })).status, 201, 'the earlier try never arrived');
});

test('an order can’t go to another shop signed in on the same browser', async (t) => {
  const { retailer, admin, order } = await startWithRetailer(t);
  const mine = (await retailer('GET', '/api/me')).body.retailer.id;
  assert.equal((await order({ CAKE: 1 }, { shop: mine })).status, 201);
  await admin('POST', '/api/admin/retailers', { name: 'Sharma Two', username: 'sharma2', password: '482913' });
  const switched = await retailer('POST', '/api/login', { username: 'sharma2', password: '482913' });
  const result = await order({ CAKE: 1 }, { shop: mine });
  assert.deepEqual([result.status, result.body.code], [409, 'ORD-06']);
  assert.match(result.body.error, /Sharma Two/);
  assert.equal((await retailer('GET', '/api/products')).body.retailer.id, switched.body.retailer.id);
});

test('two people changing the same thing don’t overwrite each other', async (t) => {
  const { admin, order } = await startWithRetailer(t);
  const [product] = (await admin('GET', '/api/admin/products')).body.products;
  const path = `/api/admin/products/${product.id}`;
  assert.equal((await admin('PUT', path, { ...product, name: 'First', was: product })).status, 200);
  const second = await admin('PUT', path, { ...product, brand: 'Second', was: product });
  assert.deepEqual([second.status, second.body.code], [409, 'PROD-05']);
  assert.equal((await admin('PUT', path, { ...product, name: 'Without the check' })).status, 200);

  const [shop] = (await admin('GET', '/api/admin/retailers')).body.retailers;
  const shopPath = `/api/admin/retailers/${shop.id}`;
  assert.equal((await admin('PUT', shopPath, { ...shop, active: true, phone: '98200 11111', was: shop })).status, 200);
  assert.equal((await admin('PUT', shopPath, { ...shop, active: true, address: 'New', was: shop })).body.code, 'SHOP-07');

  const { id, number } = (await order({ CAKE: 1 })).body.order;
  const mark = (status, was) => admin('PATCH', `/api/admin/orders/${id}`, { status, was });
  assert.equal((await mark('confirmed', 'new')).body.order.status, 'confirmed');
  const late = await mark('cancelled', 'new');
  assert.deepEqual([late.status, late.body.code, late.body.status], [409, 'ORD-10', 'confirmed']);
  assert.match(late.body.error, new RegExp(`order ${number} confirmed`));
  assert.equal((await mark('confirmed', 'new')).status, 200, 'both chose the same');
  assert.equal((await admin('PATCH', '/api/admin/orders/999', { status: 'confirmed', was: 'new' })).body.code, 'ORD-08');
});

/** A web server that gives every request the same answer, in place of a hosted database. */
async function answering(t, status, body) {
  const server = http.createServer((req, res) => { res.writeHead(status); res.end(body); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('what a hosted database says is turned into the right code', async (t) => {
  const code = async (url) => { try { await openDb({ url, authToken: 'x' }); return 'opened'; } catch (error) { return databaseProblem(error); } };
  assert.equal(await code(await answering(t, 401, '{"error":"Unauthorized"}')), 'SYS-07');
  assert.equal(await code(await answering(t, 403, '{"error":"blocked"}')), 'SYS-08');
  assert.equal(await code(await answering(t, 503, 'busy')), 'SYS-02');
  assert.equal(await code(await answering(t, 200, '<html>hello</html>')), 'SYS-02');
  assert.equal(await code('http://127.0.0.1:9'), 'SYS-02');
  assert.equal(await code('nonsense'), 'SYS-09');
  assert.equal(databaseProblem(new Error('UNIQUE constraint failed: products.sku')), '');
});

test('a database that never answers doesn’t keep people waiting', async () => {
  let calls = 0;
  const slow = { batch: async () => {}, execute: ({ sql } = {}) => (sql?.includes('hang') ? (calls += 1, new Promise(() => {})) : Promise.resolve({ columns: ['brand', 'sap_sku', 'pack_size', 'mrp', 'customer_code'], rows: [] })) };
  const db = await openDb({ client: { ...slow, execute: (statement) => slow.execute(typeof statement === 'string' ? { sql: statement } : statement) }, tooLong: 50 });
  await assert.rejects(db.all('SELECT hang'), { code: 'SYS-02', status: 503 });
  assert.equal(calls, 1);
});

test('a portal that can’t start says why in the log, and stops', async (t) => {
  const start = (env) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, PORT: '0', DATABASE_AUTH_TOKEN: 'secret-token', ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('exit', (code) => resolve({ code, output }));
    t.after(() => child.kill());
  });
  const [address, key] = await Promise.all([
    start({ DATABASE_URL: 'my-database' }), start({ DATABASE_URL: await answering(t, 401, '{}') }),
  ]);
  assert.equal(address.code, 1);
  assert.match(address.output, /SYS-09.*DATABASE_URL/);
  assert.equal(key.code, 1);
  assert.match(key.output, /SYS-07.*DATABASE_AUTH_TOKEN/);
  assert.doesNotMatch(key.output, /secret-token/);
});
