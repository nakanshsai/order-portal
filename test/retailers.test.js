import assert from 'node:assert/strict';
import test from 'node:test';
import { startWithRetailer } from './helpers.js';

const HEAD = 'Retailer name\tUsername\tPassword\tEmail\tPhone\tAddress\n';

test('retailers import from a pasted sheet, and missing passwords are created', async (t) => {
  const { admin, browser } = await startWithRetailer(t);
  const result = await admin('POST', '/api/admin/retailers/import', {
    table: `${HEAD}Gupta General\tgupta\tgupta-pass\tgupta@shop.test\t9820011111\t"12, MG Road"\nVerma Mart\t9820022222\t\t\t\t`,
  });
  assert.equal(result.body.count, 2);
  const [gupta, verma] = result.body.credentials;
  assert.deepEqual([gupta.username, gupta.password, verma.username], ['gupta', 'gupta-pass', '9820022222']);
  assert.match(verma.password, /^[a-hjkmnp-z2-9]{8}$/);
  for (const { username, password } of result.body.credentials) {
    assert.equal((await browser()('POST', '/api/login', { username, password })).status, 200, username);
  }
  const { retailers } = (await admin('GET', '/api/admin/retailers')).body;
  assert.equal(retailers.find((r) => r.username === 'gupta').address, '12, MG Road');
  assert.ok(!JSON.stringify(retailers).includes('hash'), 'passwords never leave the server');
});

test('importing an existing username updates it, and keeps what the sheet leaves out', async (t) => {
  const { admin, retailer, browser } = await startWithRetailer(t);
  const kept = await admin('POST', '/api/admin/retailers/import', { table: 'name,username,phone\nSharma & Sons,SHARMA,98111 11111' });
  assert.deepEqual(kept.body.credentials, []);
  const [sharma] = (await admin('GET', '/api/admin/retailers')).body.retailers;
  assert.deepEqual([sharma.name, sharma.phone, sharma.email], ['Sharma & Sons', '98111 11111', 'asha@sharma.test']);
  assert.equal((await retailer('GET', '/api/me')).status, 200, 'still signed in');

  await admin('POST', '/api/admin/retailers/import', { table: 'name,username,password\nSharma & Sons,sharma,brand-new' });
  assert.equal((await retailer('GET', '/api/me')).status, 401, 'a new password signs them out');
  assert.equal((await browser()('POST', '/api/login', { username: 'sharma', password: 'brand-new' })).status, 200);
});

test('a bad row stops the whole import and is named', async (t) => {
  const { admin } = await startWithRetailer(t);
  const cases = [
    ['Phone\tCity\n98200 11111\tChennai', /headings, including name or customer code or username/],
    ['Name\tPhone\nA\t12345', /^Row 2: “12345” isn’t a complete phone number/],
    ['Name\tPhone\nA\t9.82E+09', /^Row 2: Excel has shortened a long number/],
    ['Name\tCustomer code\nA\t100\nB\t100', /^Row 3: 100 appears twice/],
    [`${HEAD}Good\tgood1\t\t\t\t\nBad\tbad one\t\t\t\t`, /^Row 3: Username can use/],
    [`${HEAD}Good\tgood1\t123\t\t\t`, /^Row 2: Password must be at least 6/],
    [`${HEAD}Good\tgood1\t\tnot-an-email\t\t`, /^Row 2: “not-an-email” isn’t a complete email/],
    [`${HEAD}Good\tgood1\t\ta@b.test, c@d.test\t\t`, /^Row 2: .* isn’t a complete email/],
    [`${HEAD}A\tsame\t\t\t\t\nB\tSAME\t\t\t\t`, /^Row 3: SAME appears twice/],
    [HEAD, /nothing below/],
  ];
  for (const [table, message] of cases) {
    const result = await admin('POST', '/api/admin/retailers/import', { table });
    assert.equal(result.status, 400);
    assert.match(result.body.error, message);
  }
  assert.equal((await admin('GET', '/api/admin/retailers')).body.retailers.length, 1);
});
