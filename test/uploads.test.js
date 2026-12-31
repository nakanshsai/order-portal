import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { readXlsx } from '../server/read-xlsx.js';
import { readDay } from '../server/uploads.js';
import { toXlsx } from '../server/xlsx.js';
import { startWithRetailer } from './helpers.js';

const at = (time) => new Date(`${time}+05:30`);

/** A compressed zip, the way Excel makes them. */
function zip(files) {
  const parts = [];
  const list = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.from(content);
    const data = deflateRawSync(raw);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(8, 8); head.writeUInt32LE(crc32(raw), 14);
    head.writeUInt32LE(data.length, 18); head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(crc32(raw), 16);
    entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(raw.length, 24); entry.writeUInt16LE(name.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(head, Buffer.from(name), data);
    list.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** The rows of a file made for SAP, without its headings. */
const sapRows = (bytes) => readXlsx(bytes)[0].rows.slice(1).map((row) => row.cells);

/** Adds uploading to the usual shop, and gives the products and stores the codes SAP knows. All of them are invented. */
async function startUploads(t, now = '2026-06-05T09:00') {
  const ctx = await startWithRetailer(t, { now: () => at(now) });
  const { admin, base } = ctx;
  await admin('POST', '/api/admin/products/import', { table: 'SKU,Article\nCAKE,70001\nBISC,70002\nMILK,0400' });
  await admin('POST', '/api/admin/retailers/import', { table: [
    'Username,Name,Ship to party,Plant,Store type,SFA store code,SO name,Nilgiris plant code',
    'sharma,,5001,P100,,,Ravi,N501',
    ',Big Mart Anna Nagar,6001,P100,Chain,,Meena,',
    ',Lakshmi Stores,7001,P200,SFA,S-0001,,N701'].join('\n') });
  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-admin-password' }) });
  const Cookie = login.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  const send = async (query, body) => {
    const response = await fetch(`${base}/api/admin/uploads?${new URLSearchParams(query)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie }, body });
    return { status: response.status, body: await response.json() };
  };
  const save = async (query, body) => {
    const { ready } = (await send(query, body)).body;
    return send({ ...query, save: true, expect: ready, name: 'orders.xlsx' }, body);
  };
  const sap = async (body) => {
    const response = await fetch(`${base}/api/admin/sap`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie }, body: JSON.stringify(body) });
    return response.ok ? sapRows(Buffer.from(await response.arrayBuffer())) : response.json();
  };
  const orders = async (query = '') => (await admin('GET', `/api/admin/orders?${query}`)).body.orders;
  return { ...ctx, send, save, sap, orders };
}

const SFA = [
  ['Order No.', 'Order Date', 'Status', 'Store Code', 'Store Name', 'Channel', 'Executive Code', 'Executive Name', 'Line', 'SKU Code', 'SKU Name', 'MRP', 'Quantity', 'Line Total', 'Remarks'],
  ['SF-101', '04-06-2026', 'Submitted', 'S-0001', 'Lakshmi Stores', 'GT', 'E1', 'Kumar', 1, '70001', 'Cake', 50, 6, 300, 'Morning please'],
  ['SF-101', '04-06-2026', 'Submitted', 'S-0001', 'Lakshmi Stores', 'GT', 'E1', 'Kumar', 2, '400', 'Milk', 60, 2, 120, 'Morning please'],
  ['SF-102', '04-06-2026', 'Submitted', 'S-0009', 'New Shop', 'GT', 'E1', 'Kumar', 1, '70001', 'Cake', 50, 1, 50, ''],
  ['SF-103', '04-06-2026', 'Cancelled', 'S-0001', 'Lakshmi Stores', 'GT', 'E1', 'Kumar', 1, '70001', 'Cake', 50, 9, 450, ''],
];

test('an Excel workbook is read the way it looks in Excel', () => {
  const sheet = (rows) => `<worksheet xmlns="x"><sheetData>${rows}</sheetData></worksheet>`;
  const book = {
    '[Content_Types].xml': '<Types/>',
    'xl/workbook.xml': '<x:workbook xmlns:x="x" xmlns:r="r"><x:sheets><x:sheet name="A &amp; B" sheetId="1" r:id="rId1"/><x:sheet name="Old" sheetId="2" state="hidden" r:id="rId2"/><x:sheet name="Bare" sheetId="3" r:id="rId3"/></x:sheets></x:workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/><Relationship Id="rId3" Target="worksheets/sheet3.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd\\-mmm\\-yy"/><numFmt numFmtId="165" formatCode="0 &quot;days&quot;"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    'xl/sharedStrings.xml': '<sst><si><t>Plum &lt;cake&gt;</t></si><si><r><t>Two </t></r><r><t xml:space="preserve">parts</t></r><rPh><t>sound</t></rPh></si></sst>',
    'xl/worksheets/sheet1.xml': sheet(`<row r="2"><c r="A2" t="s"><v>0</v></c><c r="C2" t="s"><v>1</v></c><c r="D2" s="1"><v>46178</v></c><c r="E2" s="2"><v>46178</v></c><c r="F2" s="3"><v>46178.75</v></c></row>
      <row r="5"><c r="A5" t="inlineStr"><is><t>In line</t></is></c><c r="B5"><v>8901234567890</v></c><c r="C5"><v>1.5</v></c><c r="D5"/><c r="E5" t="str"><f>A1&amp;"x"</f><v>made</v></c><c r="F5" t="e"><v>#N/A</v></c><c r="G5" t="b"><v>1</v></c></row>`),
    'xl/worksheets/sheet2.xml': sheet('<row r="1"><c r="A1"><v>1</v></c></row>'),
    'xl/worksheets/sheet3.xml': sheet('<row/><row><c><v>1</v></c><c/><c><v>3</v></c></row>'),
  };
  assert.deepEqual(readXlsx(zip(book)), [
    { name: 'A & B', hidden: false, rows: [
      { at: 2, cells: ['Plum <cake>', '', 'Two parts', '2026-06-05', '46178', '2026-06-05'] },
      { at: 5, cells: ['In line', '8901234567890', '1.5', '', 'made', '', 'Yes'] }] },
    { name: 'Old', hidden: true, rows: [] },
    { name: 'Bare', hidden: false, rows: [{ at: 2, cells: ['1', '', '3'] }] }]);
  assert.deepEqual(readXlsx(toXlsx([['Name', 'Day'], ['Asha', { day: '2026-01-31' }]]))[0].rows.map((row) => row.cells), [['Name', 'Day'], ['Asha', '2026-01-31']]);

  const good = zip(book);
  for (let cut = 1; cut < good.length; cut += 37) {
    assert.throws(() => readXlsx(good.subarray(0, good.length - cut)), { code: 'UPL-01' }, 'a file that was cut short');
  }
  for (let place = 0; place < good.length; place += 5) { // A damaged file is refused or read, but never crashes the server.
    const bad = Buffer.from(good);
    bad[place] ^= 0xff;
    try { readXlsx(bad); } catch (error) { assert.match(String(error.code), /^UPL-/, `byte ${place}: ${error.stack}`); }
  }
  assert.throws(() => readXlsx(zip({ ...book, 'xl/worksheets/sheet1.xml': Buffer.alloc(70_000_000, 32) })), { code: 'UPL-04' }, 'a tiny file that unpacks to a huge one');
});

test('days are read the Indian way round', () => {
  for (const day of ['05/06/2026', '5-6-26', '05.06.2026', '2026-06-05', '05-Jun-2026', '5 June 2026', '05-06-2026 14:30', '2026-06-05T10:00:00']) assert.equal(readDay(day), '2026-06-05', day);
  for (const day of ['31/02/2026', '06/31/2026', 'soon', '46178', '5-Foo-2026']) assert.equal(readDay(day), null, day);
});

test('SFA orders are checked, saved once, and carry their SO and order number', async (t) => {
  const { send, save, orders, admin, sent } = await startUploads(t);
  const file = toXlsx(SFA, 'Order lines');
  const { status, body } = await send({ source: 'sfa' }, file);
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual([body.ready, body.cancelled, body.delivery, body.orders.map((o) => o.state)], [1, 1, '2026-06-06', ['ready', 'problem']]);
  assert.match(body.orders[1].problems[0], /S-0009, New Shop isn’t under Retailers/);
  assert.deepEqual([body.newStores, body.newProducts], [[{ code: 'S-0009', name: 'New Shop', so: 'Kumar', address: '' }], []]);
  assert.equal((await orders()).length, 0, 'checking saves nothing');

  const saved = await save({ source: 'sfa' }, file);
  assert.deepEqual([saved.status, saved.body.count], [201, 1]);
  const [order] = await orders();
  assert.deepEqual([order.source, order.reference, order.so, order.retailer_name, order.customer_code, order.order_date, order.delivery_date, order.placed_by, order.note, order.status],
    ['sfa', 'SF-101', 'Kumar', 'Lakshmi Stores', '7001', '2026-06-04', '2026-06-06', 'Admin', 'Morning please', 'new']);
  assert.deepEqual(order.items.map((i) => [i.name, i.category, i.qty]), [['Cake', 'Bakery', 6], ['Milk', 'Dairy', 2]], '400 finds 0400');
  assert.equal(sent.length, 0, 'an uploaded order isn’t emailed');

  // The same file again adds nothing. Once the new shop is there, it adds only that one.
  const again = (await send({ source: 'sfa' }, file)).body;
  assert.deepEqual([again.ready, again.orders[0].state, again.orders[0].number, again.orders[0].changed], [0, 'here', order.number, false]);
  assert.equal((await save({ source: 'sfa' }, file)).body.code, 'UPL-08');
  await admin('POST', '/api/admin/retailers/import', { table: 'Name,SFA store code,Store type\nNew Shop,S-0009,SFA' });
  assert.equal((await save({ source: 'sfa' }, file)).body.count, 1);

  // A code or name that doesn't fit is never guessed at.
  const odd = [SFA[0], SFA[1].with(0, 'SF-1').with(3, '7999').with(4, 'Other'), SFA[1].with(0, 'SF-2').with(3, 'S-7'), SFA[1].with(0, 'SF-3').with(3, 'S-8').with(4, 'sharma  stores')];
  const guesses = (await send({ source: 'sfa' }, toXlsx(odd))).body.orders;
  assert.match(guesses[0].problems[0], /7999, Other isn’t under Retailers/);
  assert.match(guesses[1].problems[0], /Lakshmi Stores has the code S-0001 here, but S-7 in the file/);
  assert.match(guesses[2].problems[0], /sharma stores has the code 5001 here, but S-8 in the file/);
  await admin('POST', '/api/admin/retailers/import', { table: 'Name,Store type\nNo Code Shop,SFA' });
  const [byName] = (await send({ source: 'sfa' }, toXlsx([SFA[0], SFA[1].with(0, 'SF-4').with(3, 'S-10').with(4, 'no code  shop')]))).body.orders;
  assert.deepEqual([byName.state, byName.store, byName.notes], ['ready', 'No Code Shop', ['Matched by name, because S-10 isn’t on any store.']]);

  // Cancelled in SFA after it was uploaded: said, but not done behind anyone's back.
  const later = SFA.map((row) => (row[0] === 'SF-101' ? row.with(2, 'Cancelled') : row));
  assert.deepEqual((await send({ source: 'sfa' }, toXlsx(later))).body.cancelledHere, [{ number: order.number, reference: 'SF-101' }]);
  const changed = SFA.map((row) => (row[8] === 2 ? row.with(12, 5) : row));
  assert.equal((await send({ source: 'sfa' }, toXlsx(changed))).body.orders[0].changed, true);

  // Cancelled here, it can come in again.
  await admin('PATCH', `/api/admin/orders/${order.id}`, { status: 'cancelled' });
  assert.equal((await save({ source: 'sfa' }, file)).body.count, 1);
  assert.equal((await orders('source=sfa')).length, 3);
  assert.equal((await orders('source=chain')).length, 0);
});

/** The columns of the real report from the SFA app that matter here, among some that don't. The rows are invented. */
const REPORT = [
  ['Order No', 'User Position Name', 'ESM Erp Id', 'User', 'Distributor', 'Outlet Erp Id', 'Outlet Name', 'Owners Name', 'Address', 'Order Date', 'Order Type', 'PrimaryCategory', 'SecondaryCategory', 'Product', 'Product ErpId',
    'Qty ( SuperUnit )', 'SuperUnit', 'Qty ( StdUnit )', 'StdUnit', 'Gross Qty', 'Qty ( Unit )', 'Unit', 'Product MRP', 'Price', 'MRP', 'Delivery Status', 'No Sales Reason'],
  ...[
    [91001, 'Kumar', '7001', 'Lakshmi Traders', 'Bakery', 'Cakes', 'Cake 200', '70001', 1, 12, ''],
    [91001, 'Kumar', '7001', 'Lakshmi Traders', 'Dairy', 'Milk', 'Milk 1L', '0400', 0, 0, ''],
    [91002, 'Divya', '7009', 'Corner Shop', 'Snacks', 'Extruded Snacks', 'Puffs', '70009', 6, 6, ''],
    [91003, 'Divya', '5001', 'Sharma', 'Dairy', 'Milk', 'Milk 1L', '0400', 0, 0, 'Last Stock Present'],
    [91004, 'Divya', '7001', 'Lakshmi Traders', '', '', '', '', '', '', 'Shop Closed'],
  ].map(([number, user, code, store, primary, mc, product, sku, boxes, pieces, reason]) => [number, 'POS-1', 'E1', user, 'Depot', code, store, 'Owner', '1 Main Road', { day: '2026-06-04' }, 'Secondary Sale', primary, mc, product, sku,
    boxes, 'Box', pieces, 'Pcs', pieces, pieces, 'Pcs', 50, 40, '50', 'Not Validated', reason]),
];

test('the SFA app’s own report is read as it downloads', async (t) => {
  const { send, save, orders, admin } = await startUploads(t);
  const { status, body } = await send({ source: 'sfa' }, toXlsx(REPORT));
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(body.orders.map((o) => [o.reference, o.state, o.store, o.so, o.order_date, o.qty]),
    [['91001', 'ready', 'Lakshmi Stores', 'Kumar', '2026-06-04', 12], ['91002', 'problem', 'Corner Shop', 'Divya', '2026-06-04', 0]], 'found by its SAP number, in pieces and not boxes');
  assert.equal(body.empty, 2, 'visits without an order');
  assert.deepEqual(body.newStores, [{ code: '7009', name: 'Corner Shop', so: 'Divya', address: '1 Main Road' }]);
  assert.deepEqual(body.newProducts, [{ code: '70009', name: 'Puffs', mc: 'Extruded Snacks', mrp: '50' }]);
  assert.equal((await save({ source: 'sfa' }, toXlsx(REPORT))).body.count, 1);
  assert.deepEqual((await orders()).map((o) => [o.reference, o.so, o.customer_code, o.items.length]), [['91001', 'Kumar', '7001', 1]]);

  // A store's own SFA code counts before another store's SAP number.
  await admin('POST', '/api/admin/retailers/import', { table: 'Ship to party,Name,Store type,SFA store code\n8001,Other Shop,SFA,7001' });
  assert.equal((await send({ source: 'sfa' }, toXlsx(REPORT))).body.orders[0].store, 'Other Shop');

  // Small changes to the headings are fine. A column that's gone is named, so an order is never saved without it.
  const heading = (from, to) => toXlsx([REPORT[0].with(REPORT[0].indexOf(from), to), ...REPORT.slice(1)]);
  assert.equal((await send({ source: 'sfa' }, heading('Outlet Erp Id', 'OutletERPID'))).status, 200);
  for (const [from, said] of [['Order No', /order number \(Order No\)/], ['User', /SO name \(User\)/], ['Outlet Erp Id', /Outlet Erp Id/], ['Product ErpId', /Product ErpId/], ['Qty ( Unit )', /Qty \( Unit \)/]]) {
    const refused = (await send({ source: 'sfa' }, heading(from, 'Something else'))).body;
    assert.equal(refused.code, 'UPL-03', from);
    assert.match(refused.error, said);
  }
});

test('the chain format sheet lists what’s in the portal, and comes back in as orders', async (t) => {
  const { send, admin, base } = await startUploads(t);
  const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-admin-password' }) });
  const Cookie = login.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ');
  const get = async (source) => Buffer.from(await (await fetch(`${base}/api/admin/uploads/template?source=${source}`, { headers: { Cookie } })).arrayBuffer());
  const book = await get('chain');
  const sheets = readXlsx(book);
  const filled = (sheet) => sheet.rows.map((row) => row.cells.filter(Boolean));
  assert.deepEqual(sheets.map((sheet) => sheet.name), ['Orders', 'How to fill', 'Stores', 'Products']);
  assert.deepEqual(filled(sheets[0]), [['PO number', 'PO date', 'PO expiry date', 'SO name', 'Store code', 'Store name', 'SKU code', 'Product', 'Quantity', 'Remarks']]);
  assert.deepEqual(filled(sheets[2]).slice(1), [['6001', 'Big Mart Anna Nagar', 'Meena', 'Meena'], ['Ravi']], 'chain outlets only, and every SO');
  assert.deepEqual(filled(sheets[3]).slice(1).map((row) => row.slice(0, 3)), [['70002', 'Biscuit', 'Bakery'], ['70001', 'Cake', 'Bakery'], ['0400', 'Milk', 'Dairy']]);

  // Its example has headings and quantities, but is never taken for an order.
  assert.equal((await send({ source: 'chain' }, book)).body.code, 'UPL-05');
  const { toWorkbook } = await import('../server/xlsx.js');
  const returned = toWorkbook(sheets.map(({ name, rows }) => ({
    name, columns: Array(10).fill({ width: 10 }),
    rows: name === 'Orders' ? [rows[0].cells, ['PO-1', { day: '2026-06-05', look: 'day' }, { day: '2026-06-20', look: 'day' }, '', '', 'Big Mart Anna Nagar', '', 'Cake', 5, 'Call first']] : rows.map((row) => row.cells.length ? row.cells : ['']),
  })));
  const { orders, sheets: read } = (await send({ source: 'chain' }, returned)).body;
  assert.deepEqual(orders.map((o) => [o.reference, o.state, o.store, o.so, o.order_date, o.po_expiry, o.qty]), [['PO-1', 'ready', 'Big Mart Anna Nagar', 'Meena', '2026-06-05', '2026-06-20', 5]]);
  assert.deepEqual(read, { read: ['Orders'], skipped: [] });
  assert.equal(filled(readXlsx(await get('store'))[0])[0][0], 'SKU code');
});

test('chain outlet orders carry a PO number, PO expiry date and SO name, in the order of the sheet', async (t) => {
  const { send, save, orders, admin } = await startUploads(t);
  const sheet = [
    ['Orders for June', '', '', '', '', '', '', '', ''], [''],
    ['PO number', 'PO date', 'PO expiry date', 'SO name', 'Store code', 'Store name', 'SKU code', 'Product', 'Quantity'],
    ['PO-9', { day: '2026-06-05' }, '06/06/2026', 'Arun', '6001', '', '70001', '', 10],
    ['', '', '', '', '', '', '70002', '', '1,200'],
    ['', '', '', '', '', '', '', 'Total', 1210],
    ['PO-3', '05/06/2026', '05-06-2026', '', '6001', '', '70001', '', 4],
    ['PO-3', '05/06/2026', '05-06-2026', '', '6001', '', '70001', '', 1],
    ['PO-3', '05/06/2026', '05-06-2026', '', '6001', '', '70002', '', 0],
    ['PO-4', '', '', '', '6001', '', '99999', 'Mystery', 1],
    ['PO-5', '', '', '', '6001', '', '70001', '', 1.5],
  ];
  const { body } = await send({ source: 'chain' }, toXlsx(sheet));
  assert.deepEqual(body.orders.map((o) => [o.reference, o.state, o.qty]), [['PO-9', 'ready', 1210], ['PO-3', 'ready', 5], ['PO-4', 'problem', 0], ['PO-5', 'problem', 0]]);
  assert.deepEqual([body.blank, body.leftOut], [1, ['row 6 of Sheet1']]);
  assert.match(body.orders[1].notes.join(' '), /Cake: listed more than once.*expires on Fri,? 5 Jun 2026, before the delivery day/);
  assert.match(body.orders[2].problems[0], /99999, Mystery isn’t under Products/);
  assert.deepEqual(body.newProducts, [{ code: '99999', name: 'Mystery', mc: '', mrp: '' }]);
  assert.match(body.orders[2].notes.join(' '), /No PO expiry date/);
  assert.match(body.orders[3].problems[0], /quantity 1\.5 in row 11 of Sheet1/);

  const saved = (await save({ source: 'chain' }, toXlsx(sheet))).body;
  const [second, first] = await orders();
  assert.deepEqual([first.reference, first.number, first.po_expiry, first.so], ['PO-9', saved.first, '2026-06-06', 'Arun']);
  assert.deepEqual([second.reference, second.number, second.so], ['PO-3', saved.first + 1, 'Meena'], 'the store’s own SO fills a gap');
  const csv = (await admin('GET', '/api/admin/orders.csv')).body;
  assert.match(csv, /Placed by,Order type,SO name,PO or SFA number,PO expiry date,MC\r\n/);
  assert.match(csv, /Chain outlet,Arun,PO-9,2026-06-06,Bakery/);

  // One upload can be taken back while nobody has worked on it.
  const [upload] = (await admin('GET', '/api/admin/uploads')).body.uploads;
  assert.deepEqual([upload.orders, upload.waiting, upload.untouched, upload.name, upload.saved_by], [2, 3, 2, 'orders.xlsx', 'Admin']);
  assert.equal((await orders(`upload=${upload.id}`)).length, 2);
  await admin('PATCH', `/api/admin/orders/${first.id}`, { status: 'confirmed' });
  assert.equal((await admin('POST', `/api/admin/uploads/${upload.id}/cancel`)).body.count, 1);
  assert.deepEqual((await orders()).map((o) => o.status), ['cancelled', 'confirmed']);
  const { uploads: [after] } = (await admin('GET', '/api/admin/uploads')).body;
  assert.deepEqual([after.orders, after.live, after.untouched, after.waiting], [2, 1, 0, 2]);
  assert.equal((await admin('POST', '/api/admin/uploads/00000000-0000-4000-8000-000000000000/cancel')).body.code, 'UPL-09');
});

test('one store’s order sheet can have several parts and no store, PO or SO of its own', async (t) => {
  const { save, send, orders, admin, retailer } = await startUploads(t);
  const [sharma] = (await admin('GET', '/api/admin/retailers')).body.retailers.filter((r) => r.username === 'sharma');
  const csv = 'BAKERY\nCODE,MATERIAL,PO QTY\n70001,Cake,3\n70002,Biscuit,\n,,\nDAIRY\nSku Des,Sku code,PO QTY\nMilk,400,2\n';
  assert.match((await send({ source: 'store' }, csv)).body.orders[0].problems[0], /No store is given/);
  const form = { source: 'store', retailer: sharma.id, delivery: '2026-06-08' };
  assert.equal((await save(form, csv)).body.count, 1);
  const [order] = await orders();
  assert.deepEqual([order.so, order.delivery_date, order.items.map((i) => [i.name, i.qty])], ['Ravi', '2026-06-08', [['Cake', 3], ['Milk', 2]]]);
  assert.equal((await send(form, csv)).body.orders[0].state, 'here', 'the same sheet twice');
  const past = (await retailer('GET', '/api/orders')).body.orders;
  assert.deepEqual([past.length, 'sap_to' in past[0].items[0], 'so_name' in past[0]], [1, false, false], 'the store sees it, without what’s only for the office');
});

test('files that can’t be used are refused with the reason', async (t) => {
  const { send, browser, admin } = await startUploads(t);
  const codeFor = async (body, query = {}) => (await send({ source: 'chain', ...query }, body)).body.code;
  assert.equal(await codeFor(''), 'UPL-01');
  assert.equal(await codeFor(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2])), 'UPL-02');
  assert.equal(await codeFor('<html><table>'), 'UPL-01');
  assert.equal(await codeFor(Buffer.from('PK\u0003\u0004 not really')), 'UPL-01');
  assert.equal(await codeFor('Name,Town\nA,B'), 'UPL-03');
  assert.equal(await codeFor('SKU code,Quantity\n70001,'), 'UPL-05');
  assert.equal(await codeFor('SKU code,Quantity\n70001,1', { source: 'other' }), 'FORM-07');
  assert.equal(await codeFor('SKU code,Quantity\n70001,1', { delivery: '2026-06-05' }), 'ORD-13');
  assert.equal(await codeFor(Buffer.alloc(6_000_000, 65)), 'SYS-04');
  // Saving has to match what the page showed.
  const file = 'PO number,Store code,SKU code,Quantity\nA1,6001,70001,1';
  assert.equal((await send({ source: 'chain', save: true, expect: 2 }, file)).body.code, 'UPL-07');

  // A blocked store's order waits, and a chain outlet has no way to sign in.
  const big = (await admin('GET', '/api/admin/retailers')).body.retailers.find((r) => r.type === 'chain');
  await admin('PUT', `/api/admin/retailers/${big.id}`, { ...big, active: true, password: '123456' });
  assert.equal((await browser()('POST', '/api/login', { username: big.username, password: '123456' })).body.code, 'SIGN-02');
  await admin('PUT', `/api/admin/retailers/${big.id}`, { ...big, active: false });
  assert.match((await send({ source: 'chain' }, file)).body.orders[0].problems[0], /is blocked/);
});

test('focused MCs go in BrandBridge’s SAP file and the rest in the Nilgiris one, each line once', async (t) => {
  const { save, sap, admin, order } = await startUploads(t);
  await save({ source: 'sfa' }, toXlsx(SFA));
  await save({ source: 'chain' }, 'PO number,PO expiry date,Store code,SKU code,Quantity\nPO-9,30/06/2026,6001,70001,10\nPO-9,30/06/2026,6001,400,4');
  await order({ CAKE: 1, MILK: 2 });
  const about = async (query = 'date=2026-06-06') => (await admin('GET', `/api/admin/sap?${query}`)).body;
  assert.deepEqual([(await about()).lines, 'other' in await about()], [6, false], 'one file until focused MCs are chosen');

  assert.equal((await admin('GET', '/api/admin/settings')).body.mcs.length, 2);
  await admin('PUT', '/api/admin/settings', { focusedMcs: ['bakery'], sapText: '{so}' });
  let state = await about();
  assert.deepEqual([state.orders, state.lines, state.other.orders, state.other.incomplete.length], [3, 3, 0, 3]);
  assert.deepEqual(state.other.incomplete.find((o) => o.name === 'Big Mart Anna Nagar').missing, ['Nilgiris plant code', 'Nilgiris sales organisation, under Settings']);
  await admin('PUT', '/api/admin/settings', { nilgirisSalesOrg: 'NO01', nilgirisPlant: 'N000', nilgirisDocType: 'ZN' });
  state = await about();
  assert.deepEqual([state.other.orders, state.other.lines, state.other.incomplete], [3, 3, []]);

  assert.deepEqual([(await about('date=2026-06-06&plant=P200')).orders, (await about('date=2026-06-06&plant=P200')).other.orders], [1, 3], 'the plant only narrows BrandBridge’s file');

  const col = (rows) => rows.map((row) => [row[0], row[1], row[5], row[6], row[8], row[10], row[11], row[12]]);
  const { sapDocType, sapSalesOrg } = (await admin('GET', '/api/admin/settings')).body.settings;
  assert.deepEqual(col(await sap({ date: '2026-06-06' })), [
    [sapDocType, sapSalesOrg, '7001', 'SF-101', '70001', '6', 'P200', 'Kumar'],
    [sapDocType, sapSalesOrg, '6001', 'PO-9', '70001', '10', 'P100', 'Meena'],
    [sapDocType, sapSalesOrg, '5001', '500146178OC', '70001', '1', 'P100', 'Ravi']]);
  assert.deepEqual([(await about()).orders, (await about()).already, (await about()).other.orders], [0, 3, 3], 'the other file still waits');
  assert.deepEqual(col(await sap({ date: '2026-06-06', file: 'other' })), [
    ['ZN', 'NO01', '7001', 'SF-101', '0400', '2', 'N701', 'Kumar'],
    ['ZN', 'NO01', '6001', 'PO-9', '0400', '4', 'N000', 'Meena'],
    ['ZN', 'NO01', '5001', '500146178OC', '0400', '2', 'N501', 'Ravi']]);
  assert.equal((await sap({ date: '2026-06-06', file: 'other' })).code, 'ORD-14');

  // Moving an MC later doesn't put a line in the other file as well.
  await admin('PUT', '/api/admin/settings', { focusedMcs: ['Dairy'] });
  state = await about();
  assert.deepEqual([state.orders, state.other.orders], [0, 0]);
  assert.deepEqual((await sap({ date: '2026-06-06', again: true })).map((row) => row[8]), ['70001', '70001', '70001']);

  // One upload, or one kind of order, by itself. SFA orders can use the usual PO number instead.
  await admin('PUT', '/api/admin/settings', { focusedMcs: [], sapSfaPo: 'usual' });
  const { uploads } = (await admin('GET', '/api/admin/uploads')).body;
  const sfa = uploads.find((u) => u.source === 'sfa');
  assert.deepEqual((await sap({ upload: sfa.id, again: true })).map((row) => row[6]), ['700146177OC']);
  assert.equal((await about('date=2026-06-06&source=chain&again=true')).lines, 1);
});

test('a product without an MC holds its order back while files are split', async (t) => {
  const { admin, order, sap, product } = await startUploads(t);
  await admin('POST', '/api/admin/products', { sap_sku: '70009', name: 'Plain' });
  await admin('PUT', '/api/admin/settings', { focusedMcs: ['Bakery'], nilgirisSalesOrg: 'NO01' });
  const plain = (await admin('GET', '/api/admin/products')).body.products.find((p) => p.name === 'Plain');
  product.PLAIN = plain.id;
  await order({ CAKE: 1, PLAIN: 1 });
  await order({ PLAIN: 1 });
  const state = (await admin('GET', '/api/admin/sap?date=2026-06-06')).body;
  assert.deepEqual([state.orders, state.incomplete.map((o) => o.missing), state.other.incomplete], [0, [['MC for Plain'], ['MC for Plain']], []]);
  await admin('POST', '/api/admin/products/import', { table: 'SAP SKU ID,MC\n70009,Bakery' });
  assert.equal((await sap({ date: '2026-06-06' })).length, 3);
});

test('orders downloaded for SAP before there were two files stay downloaded', async (t) => {
  const { admin, order, sap, db } = await startUploads(t);
  await order({ CAKE: 1, MILK: 2 });
  await db.run(`UPDATE orders SET sap_at = '2026-06-05T04:00:00.000Z x'`); // As the earlier version marked them.
  await admin('PUT', '/api/admin/settings', { focusedMcs: ['Bakery'], nilgirisSalesOrg: 'NO01' });
  const state = (await admin('GET', '/api/admin/sap?date=2026-06-06')).body;
  assert.deepEqual([state.orders, state.already, state.other.orders], [0, 1, 0]);
  assert.equal((await sap({ date: '2026-06-06', again: true })).length, 2, 'all of it was in BrandBridge’s file');
});

test('two people downloading at once never get the same line', async (t) => {
  const { order, sap } = await startUploads(t);
  for (let i = 0; i < 4; i += 1) await order({ CAKE: 1, MILK: 1 });
  const files = await Promise.all([1, 2, 3].map(() => sap({ date: '2026-06-06' })));
  assert.equal(files.filter(Array.isArray).flat().length, 8);
});

test('stores are matched to their SO, one at a time or as a list', async (t) => {
  const { admin, order, orders } = await startUploads(t);
  const stores = async () => (await admin('GET', '/api/admin/retailers')).body.retailers;
  const sharma = (await stores()).find((r) => r.username === 'sharma');
  assert.equal((await admin('PATCH', `/api/admin/retailers/${sharma.id}`, { so_name: 'Divya', was: 'Ravi' })).status, 200);
  const late = await admin('PATCH', `/api/admin/retailers/${sharma.id}`, { so_name: 'Arun', was: 'Ravi' });
  assert.deepEqual([late.status, late.body.code, late.body.so_name], [409, 'SHOP-07', 'Divya']);
  assert.equal((await admin('PATCH', '/api/admin/retailers/999', { so_name: 'A' })).body.code, 'SHOP-03');
  await order({ CAKE: 1 });
  assert.equal((await orders())[0].so, 'Divya');

  const load = (table) => admin('POST', '/api/admin/so/import', { table });
  const list = (await admin('GET', '/api/admin/so.csv')).body;
  assert.match(list, /Customer code,SFA store code,Store name,Store type,SO name\r\n6001,,Big Mart Anna Nagar,Chain,Meena/);
  assert.equal((await load(list.replace('Divya', 'Suresh'))).body.count, 2, 'an empty cell changes nothing');
  assert.equal((await stores()).find((r) => r.id === sharma.id).so_name, 'Suresh');
  assert.equal((await orders())[0].so, 'Divya', 'an order keeps the SO it was placed under');
  assert.equal((await load('Store,SO\nLakshmi Stores,Kumar')).body.count, 1);
  assert.deepEqual([(await load('Store code,SO\n1234,Kumar')).body.code, (await load('Store,SO\nLakshmi Stores,A\nLakshmi Stores,B')).body.code, (await load('Store,SO\nLakshmi Stores,')).body.code], ['IMP-13', 'IMP-04', 'IMP-05']);
  assert.equal((await stores()).length, 3, 'a list of SOs never adds a store');
  assert.equal((await admin('POST', '/api/admin/retailers/import', { table: 'Name,Store type\nX,Kiosk' })).body.code, 'SHOP-10');
  assert.equal((await admin('POST', '/api/admin/retailers', { name: 'Y', type: 'sfa', sfa_code: 's-0001' })).body.code, 'SHOP-09');
});
