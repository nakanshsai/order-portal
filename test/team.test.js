import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import test from 'node:test';
import { nextDelivery, shopDelivery } from '../server/delivery.js';
import { startWithRetailer } from './helpers.js';

const at = (time) => new Date(`${time}:00+05:30`); // Times are written as they are in India.
const RULES = { timeZone: 'Asia/Kolkata', orderCutoff: '11:00', afterCutoff: 'next', deliveryDays: [0, 1, 2, 3, 4, 5, 6] };

/** Signs someone from the team in, on a browser of their own. */
async function join({ admin, browser }, role, username = role) {
  assert.equal((await admin('POST', '/api/admin/staff', { name: `The ${role}`, username, role, password: 'team-password' })).status, 201);
  const person = browser();
  assert.equal((await person('POST', '/api/admin/login', { username, password: 'team-password' })).status, 200);
  return person;
}

/** The rows of the first sheet of an .xlsx, as { value, type } cells. */
function readSheet(file) {
  let sheet = '';
  for (let at = 0; file.readUInt32LE(at) === 0x04034b50;) {
    const [size, nameLength] = [file.readUInt32LE(at + 18), file.readUInt16LE(at + 26)];
    const start = at + 30 + nameLength;
    if (file.toString('latin1', at + 30, start) === 'xl/worksheets/sheet1.xml') sheet = inflateRawSync(file.subarray(start, start + size)).toString();
    at = start + size;
  }
  return [...sheet.matchAll(/<row [^>]*>(.*?)<\/row>/g)].map(([, row]) =>
    [...row.matchAll(/<c [^>]*?(?: (s|t)="[^"]*")?>(?:<v>(.*?)<\/v>|<is><t[^>]*>(.*?)<\/t><\/is>)<\/c>/g)]
      .map(([, kind, number, words]) => (number === undefined ? words : kind === 's' ? { day: Number(number) } : Number(number))));
}

test('an order before 11 am on the 29th is delivered on the 30th, and from 11 am on the 31st', () => {
  const date = (time, rules = {}, own = '') => shopDelivery({ ...RULES, ...rules }, own, at(time)).date;
  assert.equal(date('2026-12-29T10:59'), '2026-12-30');
  assert.equal(date('2026-12-29T11:00'), '2026-12-31');
  assert.equal(date('2026-12-29T23:59'), '2026-12-31');
  assert.equal(date('2026-12-30T00:01'), '2026-12-31', 'a new day has a new cut-off');
  assert.equal(date('2026-12-31T12:00'), '2027-01-02', 'over the new year');
  assert.equal(date('2026-12-29T14:00', { orderCutoff: '' }), '2026-12-30', 'no cut-off');
  assert.equal(date('2026-12-29T14:00', {}, '16:00'), '2026-12-30', 'this shop’s own cut-off');
  const noSunday = { deliveryDays: [1, 2, 3, 4, 5, 6] };
  assert.equal(date('2026-12-26T10:00', noSunday), '2026-12-28', 'Saturday’s order skips Sunday');
  assert.equal(date('2026-12-26T12:00', noSunday), '2026-12-29');
  assert.equal(nextDelivery('2026-12-26', { ...RULES, ...noSunday }), '2026-12-28');
});

test('a shop can order several times a day, and is told when the cut-off moves its delivery', async (t) => {
  let now = at('2026-12-29T10:58');
  const { order, retailer, admin } = await startWithRetailer(t, { now: () => now });
  assert.equal((await retailer('GET', '/api/products')).body.delivery.date, '2026-12-30');
  assert.equal((await order({ CAKE: 1 }, { delivery: '2026-12-30' })).body.order.delivery_date, '2026-12-30');
  assert.equal((await order({ CAKE: 1 }, { delivery: '2026-12-30' })).status, 201);

  now = at('2026-12-29T11:01');
  const requestId = randomUUID();
  const late = await order({ MILK: 1 }, { requestId, delivery: '2026-12-30' });
  assert.deepEqual([late.status, late.body.code, late.body.delivery.date], [409, 'ORD-11', '2026-12-31']);
  assert.match(late.body.error, /past 11:00 am.*Thu, 31 Dec 2026/);
  assert.equal((await order({ MILK: 1 }, { requestId, delivery: '2026-12-31' })).body.order.delivery_date, '2026-12-31');
  // The answer to an order placed in time is the same when it's asked for again after the cut-off.
  assert.equal((await order({ MILK: 1 }, { requestId, delivery: '2026-12-30' })).status, 200);

  await admin('PUT', '/api/admin/settings', { afterCutoff: 'closed' });
  assert.equal((await order({ BISC: 1 })).body.code, 'ORD-12');
  await admin('PUT', '/api/admin/settings', { orderCutoff: '16:30' });
  assert.equal((await order({ BISC: 1 })).body.order.delivery_date, '2026-12-30');
  assert.equal((await admin('PUT', '/api/admin/settings', { orderCutoff: '25:00' })).body.code, 'SET-10');
  assert.equal((await admin('PUT', '/api/admin/settings', { deliveryDays: [] })).body.code, 'SET-11');
  const count = async (query) => (await admin('GET', `/api/admin/totals?${query}`)).body.orders;
  assert.deepEqual([await count('date=2026-12-29'), await count('date=2026-12-30&by=delivery'), await count('date=2026-12-31&by=delivery')], [4, 3, 1]);
  assert.equal((await admin('GET', '/api/admin/orders?delivery=2026-12-31')).body.orders.length, 1);
});

test('the sales manager orders for any retailer after the cut-off', async (t) => {
  const ctx = await startWithRetailer(t, { now: () => at('2026-12-29T18:00') });
  const { admin, product, retailer, sent } = ctx;
  const sales = await join(ctx, 'sales');
  const [{ id }] = (await sales('GET', '/api/admin/retailers')).body.retailers;
  assert.equal((await sales('POST', '/api/admin/order-for', { retailer: id })).status, 200);
  const page = (await sales('GET', '/api/products')).body;
  assert.deepEqual([page.retailer.name, page.retailer.placed_by, page.delivery.date], ['Sharma Stores', 'The sales', '2026-12-30']);
  const place = (delivery) => sales('POST', '/api/orders', { requestId: randomUUID(), items: [{ productId: product.CAKE, qty: 2 }], delivery });
  const { body } = await place('2026-12-30');
  assert.deepEqual([body.order.delivery_date, body.order.placed_by], ['2026-12-30', 'The sales']);
  assert.equal((await place('2027-01-05')).status, 201, 'a later day is fine');
  for (const day of ['2026-12-29', '2027-06-01', '2026-02-31', 'x']) assert.equal((await place(day)).body.code, 'ORD-13', day);
  assert.equal((await retailer('GET', '/api/orders')).body.orders.length, 2, 'the shop sees them too');
  assert.match(sent[0].text, /Delivery on Wed, 30 Dec 2026[\s\S]*Placed for them by The sales/);

  // Being blocked ends both the admin area and the shop's page.
  const [person] = (await admin('GET', '/api/admin/staff')).body.staff;
  await admin('PUT', `/api/admin/staff/${person.id}`, { ...person, active: false });
  assert.equal((await sales('GET', '/api/admin/me')).status, 401);
  assert.equal((await sales('GET', '/api/products')).status, 401);
  assert.equal((await sales('POST', '/api/admin/login', { username: 'sales', password: 'team-password' })).body.code, 'SIGN-13');
  assert.equal((await retailer('GET', '/api/products')).status, 200);

  // Signing out of the admin area closes the shop's page as well.
  await admin('POST', '/api/admin/order-for', { retailer: id });
  assert.equal((await admin('GET', '/api/me')).body.retailer.placed_by, 'Admin');
  await admin('POST', '/api/admin/logout');
  assert.equal((await admin('GET', '/api/me')).status, 401);
});

test('each team login can do its own work and nothing more', async (t) => {
  const ctx = await startWithRetailer(t);
  const { admin, product, order, retailer } = ctx;
  await order({ CAKE: 1 });
  const [sales, warehouse] = [await join(ctx, 'sales'), await join(ctx, 'warehouse')];
  const [{ id: shop }] = (await admin('GET', '/api/admin/retailers')).body.retailers;
  const [{ id: orderId }] = (await admin('GET', '/api/admin/orders')).body.orders;
  const both = [['GET', '/orders'], ['GET', '/orders.csv'], ['GET', '/totals'], ['GET', '/me'], ['GET', '/sap?date=2026-12-30'], ['PATCH', `/orders/${orderId}`, { status: 'confirmed' }]];
  const salesOnly = [['GET', '/products'], ['GET', '/products.csv'], ['GET', '/retailers.csv'], ['POST', '/order-for', { retailer: shop }],
    ['PUT', `/products/${product.CAKE}`, { sku: 'CAKE', name: 'Cake', mrp: '45' }], ['POST', '/products', { sku: 'N', name: 'New' }],
    ['POST', '/products/import', { table: 'SKU,MRP\nMILK,60' }], ['POST', '/products/bulk', { action: 'deactivate', ids: [product.BISC] }],
    ['PUT', `/retailers/${shop}`, { name: 'Sharma Stores', username: 'sharma' }], ['POST', '/retailers', { name: 'B', password: '123456' }],
    ['POST', '/retailers/import', { table: 'Username,Address\nsharma,Chennai' }], ['POST', `/orders/${orderId}/email`, { kind: 'order' }]];
  const nobody = [['GET', '/settings'], ['PUT', '/settings', { orderCutoff: '' }], ['GET', '/staff'], ['POST', '/staff', {}], ['PUT', '/staff/1', {}],
    ['POST', '/password', {}], ['GET', '/emails'], ['GET', '/problems'], ['DELETE', `/retailers/${shop}`], ['POST', '/products/bulk', { action: 'delete', ids: [product.CAKE] }],
    ['POST', '/test-code', {}]];
  const status = async (who, [method, path, body]) => (await who(method, `/api/admin${path}`, body)).status;
  for (const request of both) for (const who of [sales, warehouse]) assert.equal(await status(who, request), 200, request.join(' '));
  for (const request of salesOnly) {
    assert.ok([200, 201].includes(await status(sales, request)), request.join(' '));
    assert.equal(await status(warehouse, request), 403, request.join(' '));
  }
  for (const request of nobody) for (const who of [sales, warehouse]) assert.equal(await status(who, request), 403, request.join(' '));
  assert.equal(await status(retailer, ['GET', '/orders']), 401, 'a shop isn’t on the team');
  assert.deepEqual(Object.keys((await warehouse('GET', '/api/admin/retailers')).body.retailers[0]).sort(), ['active', 'customer_code', 'id', 'name']);

  const add = (body) => admin('POST', '/api/admin/staff', { name: 'X', username: 'x', role: 'sales', password: 'long-enough', ...body });
  assert.deepEqual([(await add({ username: 'SALES' })).body.code, (await add({ password: 'short' })).body.code, (await add({ role: 'admin' })).body.code],
    ['TEAM-01', 'TEAM-03', 'FORM-07']);
  assert.equal((await admin('PUT', '/api/admin/staff/99', { name: 'X', username: 'x', role: 'sales' })).body.code, 'TEAM-02');
});

test('the SAP file has the columns SAP’s upload expects, and no order goes in two files', async (t) => {
  const ctx = await startWithRetailer(t, { now: () => at('2026-06-05T09:00') });
  const { admin, order, base } = ctx;
  await admin('PUT', '/api/admin/settings', { plants: '1102\tNorth\n1103 South' });
  await admin('POST', '/api/admin/retailers/import', { table: 'Username,Ship to party,Plant\nsharma,555001,1103' });
  await admin('POST', '/api/admin/products/import', { table: 'SKU,Article\nCAKE,70000001\nMILK,0400' });
  await order({ CAKE: 3, MILK: 1 });
  await order({ CAKE: 5 });
  await order({ BISC: 1 }); // Has no SAP code.
  const { orders } = (await admin('GET', '/api/admin/orders')).body;
  const cancelled = (await order({ CAKE: 9 })).body.order;
  await admin('PATCH', `/api/admin/orders/${cancelled.id}`, { status: 'cancelled' });

  const warehouse = await join(ctx, 'warehouse');
  const check = async (query = '') => (await warehouse('GET', `/api/admin/sap?date=2026-06-06${query}`)).body;
  assert.deepEqual(await check(), { orders: 2, lines: 3, incomplete: [{ number: orders[0].number, name: 'Sharma Stores', missing: ['SAP SKU ID for Biscuit'] }], already: 0 });
  assert.equal((await check('&plant=1102')).orders, 0);

  const cookie = (await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'warehouse', password: 'team-password' }) }))
    .headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  const download = (body) => fetch(`${base}/api/admin/sap`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ date: '2026-06-06', ...body }) });
  const file = await download();
  assert.match(file.headers.get('content-disposition'), /sap-orders-2026-06-06\.xlsx/);
  const day = { day: 46178 };
  assert.deepEqual(readSheet(Buffer.from(await file.arrayBuffer())), [
    ['Doc Type', 'Sales. Org', 'Dist. Channel', 'Division', 'Sold to Party', 'Ship to Party ', 'PO Number', 'Date', 'Article', 'Discription', 'Qty', 'Plant ', 'Text'],
    ['ZSSO', 'BB00', 'OC', '00', 555001, 555001, '55500146178OC', day, 70000001, 'X', 3, '1103', 'X'],
    ['ZSSO', 'BB00', 'OC', '00', 555001, 555001, '55500146178OC', day, '0400', 'X', 1, '1103', 'X'],
    ['ZSSO', 'BB00', 'OC', '00', 555001, 555001, '55500146178OC-2', day, 70000001, 'X', 5, '1103', 'X'],
  ]);

  assert.deepEqual([(await check()).orders, (await check()).already, (await check('&again=true')).orders], [0, 2, 2]);
  assert.equal((await (await download()).json()).code, 'ORD-14');
  await order({ CAKE: 7 });
  const next = readSheet(Buffer.from(await (await download()).arrayBuffer()));
  assert.deepEqual([next.length, next[1][10], next[1][6]], [2, 7, '55500146178OC-5'], 'only the new one');

  // Everything that isn't from the masters is chosen in Settings. The order without a code joins once it has one.
  await admin('PUT', '/api/admin/settings', { sapSalesOrg: '9000', sapDate: 'delivery', sapPo: 'BB-{number}', sapText: '' });
  await admin('POST', '/api/admin/products/import', { table: 'SKU,Article\nBISC,70000009' });
  const [, row] = readSheet(Buffer.from(await (await download()).arrayBuffer()));
  assert.deepEqual([row[1], row[6], row[7], row[8], row[12]], ['9000', `BB-${orders[0].number}`, { day: 46179 }, 70000009, '']);
});

test('retailers have a ship-to party, sold-to party, plant and cut-off', async (t) => {
  const { admin } = await startWithRetailer(t);
  const load = (table) => admin('POST', '/api/admin/retailers/import', { table });
  await admin('PUT', '/api/admin/settings', { plants: '1101 East\n1103 South' });
  assert.equal((await admin('PUT', '/api/admin/settings', { plants: '1101 A\n1101 B' })).body.code, 'SET-12');
  assert.equal((await load('Username,Ship to party,Sold to party,Plant code,Cut-off time\nsharma,9001,8001,1103,9:30:00')).status, 200);
  const sharma = async () => (await admin('GET', '/api/admin/retailers')).body.retailers.find((r) => r.username === 'sharma');
  const codes = ({ customer_code, sold_to, plant, cutoff }) => [customer_code, sold_to, plant, cutoff];
  assert.deepEqual(codes(await sharma()), ['9001', '8001', '1103', '09:30']);
  await load('Sold to party,Ship to party,Name,Password\n8001,9002,Second shop,123456');
  assert.equal((await admin('GET', '/api/admin/retailers')).body.retailers.length, 2, 'two shops can share a sold-to party');
  assert.match((await load('Ship to party,Plant\n9001,9999')).body.error, /Row 2: Plant 9999 isn’t in the list. Use 1101, 1103/);
  // A downloaded list goes back in without changing anything.
  const before = await sharma();
  assert.equal((await load((await admin('GET', '/api/admin/retailers.csv')).body)).body.added, 0);
  assert.deepEqual(await sharma(), before);
  const { id } = before;
  assert.equal((await admin('PUT', `/api/admin/retailers/${id}`, { ...before, sold_to: '9001', active: true, was: before })).status, 200);
  assert.equal((await sharma()).sold_to, '', 'the same as the ship-to party');
});
