import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { ERRORS, GROUPS } from '../public/js/errors.js';
import { quiet, startApp, startWithRetailer, until } from './helpers.js';

const sources = [...readdirSync('server').map((name) => `server/${name}`), ...readdirSync('public/js').map((name) => `public/js/${name}`)]
  .filter((name) => !name.endsWith('/errors.js')).map((name) => [name, readFileSync(name, 'utf8')]);

test('every code that’s used is in the list, and every code in the list is used', () => {
  const used = new Set();
  for (const [name, source] of sources) {
    for (const [, code] of source.matchAll(/'([A-Z]{3,4}-\d\d)'/g)) {
      assert.ok(ERRORS[code], `${code} in ${name} isn’t in errors.js`);
      used.add(code);
    }
  }
  assert.deepEqual(Object.keys(ERRORS).filter((code) => !used.has(code)), []);
  for (const [code, [status, meaning, fix]] of Object.entries(ERRORS)) {
    assert.ok(GROUPS[code.split('-')[0]], code);
    assert.ok(status === 0 || (status >= 400 && status < 600), code);
    assert.ok(meaning.length > 10 && fix.length > 5, code);
  }
});

test('everything the server refuses comes with a code', async (t) => {
  const { retailer, admin, browser, order, product } = await startWithRetailer(t);
  const stranger = browser();
  const code = async (who, ...request) => { const { status, body } = await who(...request); return [status, body.code]; };
  assert.deepEqual(await code(stranger, 'GET', '/api/products'), [401, 'SIGN-01']);
  assert.deepEqual(await code(stranger, 'POST', '/api/login', { username: 'sharma', password: 'wrong' }), [401, 'SIGN-02']);
  assert.deepEqual(await code(stranger, 'POST', '/api/login', { username: '' }), [400, 'FORM-01']);
  assert.deepEqual(await code(order, {}), [400, 'ORD-01']);
  assert.deepEqual(await code(order, { CAKE: 10_000 }), [400, 'ORD-03']);
  assert.deepEqual(await code(retailer, 'POST', '/api/orders', { requestId: 'x' }), [400, 'ORD-05']);
  assert.deepEqual(await code(retailer, 'GET', '/api/nothing'), [404, 'SYS-03']);
  assert.deepEqual(await code(admin, 'POST', '/api/admin/products', { sku: 'CAKE', name: 'Again' }), [409, 'PROD-01']);
  assert.deepEqual(await code(admin, 'PUT', '/api/admin/products/999', { sku: 'X', name: 'X' }), [404, 'PROD-03']);
  assert.deepEqual(await code(admin, 'POST', '/api/admin/retailers', { name: 'B', username: 'sharma', password: '123456' }), [409, 'SHOP-01']);
  assert.deepEqual(await code(admin, 'POST', '/api/admin/products/import', { table: 'SKU,Name\nA,One\nA,Two' }), [400, 'IMP-04']);
  assert.deepEqual(await code(admin, 'PUT', '/api/admin/settings', { emailService: 'resend' }), [400, 'SET-08']);
  assert.deepEqual(await code(admin, 'PUT', '/api/admin/settings', { helpPhone: '12' }), [400, 'FORM-06']);
  assert.deepEqual(await code(admin, 'GET', '/api/admin/emails/99/message'), [404, 'MAIL-03']);
  await admin('POST', '/api/admin/products/bulk', { action: 'deactivate', ids: [product.MILK] });
  assert.deepEqual(await code(order, { MILK: 1 }), [409, 'ORD-04']);
});

test('requests the server can’t read are refused with a code too', async (t) => {
  const { base } = await startApp(t);
  const post = async (body, headers = { 'Content-Type': 'application/json' }) => {
    const response = await fetch(`${base}/api/login`, { method: 'POST', body, headers });
    return [response.status, (await response.json()).code];
  };
  assert.deepEqual(await post('{"broken'), [400, 'SYS-05']);
  assert.deepEqual(await post(JSON.stringify({ username: 'x'.repeat(1_200_000) })), [413, 'SYS-04']);
  assert.deepEqual(await post('{}', { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }), [403, 'SYS-06']);
  const bad = await fetch(`${base}/api/%E0%A4%A`);
  assert.equal((await bad.json()).code.startsWith('SYS-0'), true);
});

test('an unexpected failure gets a reference the admin can look up', async (t) => {
  const logged = [];
  const { retailer, admin, fault } = await startWithRetailer(t, { log: { ...quiet, error: (...parts) => logged.push(parts.join(' ')) } });
  Object.assign(fault, { error: new Error('no such column: colour'), times: 1 });
  const { status, body } = await retailer('GET', '/api/orders');
  assert.deepEqual([status, body.code], [500, 'SYS-01']);
  assert.match(body.ref, /^[A-Z2-9]{6}$/);
  assert.doesNotMatch(JSON.stringify(body), /colour/, 'the visitor isn’t shown the inner details');
  assert.match(logged.join('\n'), new RegExp(`SYS-01 ${body.ref}, GET /api/orders`));
  const saved = await until(async () => (await admin('GET', '/api/admin/problems')).body.problems.find((p) => p.ref === body.ref));
  assert.equal(saved.place, 'GET /api/orders');
  assert.match(saved.detail, /no such column: colour/);
});

test('a failure that also broke the database is still listed afterwards', async (t) => {
  const { retailer, admin, fault } = await startWithRetailer(t);
  Object.assign(fault, { error: new Error('disk image is malformed'), times: Infinity });
  const { ref } = (await retailer('GET', '/api/products')).body;
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  Object.assign(fault, { error: Object.assign(new Error('Server returned HTTP status 503'), { code: 'SERVER_ERROR' }) });
  await Promise.all([1, 2, 3].map(() => retailer('GET', '/api/products')));
  fault.error = null;
  const { problems } = (await admin('GET', '/api/admin/problems')).body;
  assert.ok(problems.some((p) => p.ref === ref && p.code === 'SYS-01'));
  assert.equal(problems.filter((p) => p.code === 'SYS-02').length, 1, 'one note for the whole outage');
});

test('a page that crashed in someone’s browser is listed, and only a few are taken from each visitor', async (t) => {
  const { browser, admin } = await startApp(t);
  const visitor = browser();
  const report = (code = 'APP-01') => visitor('POST', '/api/problems', { code, place: '/#past', detail: 'TypeError: x is undefined' });
  const { status, body } = await report();
  assert.equal(status, 201);
  const [saved] = await until(async () => { const { problems } = (await admin('GET', '/api/admin/problems')).body; return problems.length && problems; });
  assert.deepEqual([saved.ref, saved.code, saved.place], [body.ref, 'APP-01', '/#past']);
  assert.match(saved.detail, /x is undefined/);
  assert.equal((await report('SYS-01')).status, 400);
  assert.equal((await report('constructor')).status, 400);
  const answers = [];
  for (let i = 0; i < 25; i += 1) answers.push((await report()).status);
  assert.equal(answers.at(-1), 429);
  assert.equal((await visitor('GET', '/api/admin/problems')).status, 401);
});

test('too many wrong passwords says how long to wait', async (t) => {
  const { browser } = await startWithRetailer(t);
  const visitor = browser();
  const attempt = () => visitor('POST', '/api/login', { username: 'sharma', password: 'wrong!' });
  for (let i = 0; i < 10; i += 1) assert.equal((await attempt()).body.code, 'SIGN-02');
  const blocked = await attempt();
  assert.deepEqual([blocked.status, blocked.body.code], [429, 'SIGN-03']);
  assert.match(blocked.body.error, /Try again in 15 minutes/);
  assert.equal(blocked.headers.get('retry-after'), '900');
});

test('opening a wrong address shows a page with a way back', async (t) => {
  const { base } = await startApp(t);
  const accept = { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
  const missing = await fetch(`${base}/ordres`, { headers: accept });
  const html = await missing.text();
  assert.equal(missing.status, 404);
  assert.match(html, /This page doesn’t exist/);
  assert.match(html, /SYS-03/);
  assert.match(html, /href="\/"/);
  // A list opened in a new tab after signing out explains itself too, instead of showing raw data.
  const list = await fetch(`${base}/api/admin/orders.csv`, { headers: accept });
  assert.equal(list.status, 401);
  assert.match(await list.text(), /You’re signed out/);
  const data = await fetch(`${base}/api/admin/orders.csv`);
  assert.equal((await data.json()).code, 'SIGN-01');
});

test('the help phone and email reach the pages', async (t) => {
  const { admin, browser } = await startApp(t);
  assert.deepEqual((await browser()('GET', '/api/config')).body.help, { phone: '', email: '' });
  await admin('PUT', '/api/admin/settings', { helpPhone: '98200 00000', helpEmail: 'help@example.test' });
  assert.deepEqual((await browser()('GET', '/api/config')).body.help, { phone: '98200 00000', email: 'help@example.test' });
});

test('the offline copy has every page, script and font, and nothing private', async (t) => {
  const { base } = await startApp(t);
  const response = await fetch(`${base}/sw.js`);
  assert.match(response.headers.get('content-type'), /javascript/);
  const source = await response.text();
  const files = JSON.parse(/const FILES = (\[.*\]);/.exec(source)[1]);
  for (const file of ['/', '/admin', '/js/retailer.js', '/js/screens.js', '/css/styles.css', '/fonts/montserrat.woff2', '/brand/logo.png']) assert.ok(files.includes(file), file);
  assert.ok(!files.some((file) => file.startsWith('/api')));
  for (const file of files) assert.equal((await fetch(base + file)).status, 200, file);
});
