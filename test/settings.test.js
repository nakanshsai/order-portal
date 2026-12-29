import assert from 'node:assert/strict';
import test from 'node:test';
import { ADMIN_PASSWORD, quiet, startApp, startWithRetailer, until } from './helpers.js';

test('a new portal is set up once, and from elsewhere only with the code in the server’s log', async (t) => {
  const logged = [];
  const { browser } = await startApp(t, { setUp: false, log: { ...quiet, warn: (line) => logged.push(line) } });
  const outside = { 'X-Forwarded-For': '203.0.113.9' };
  const stranger = browser();
  const details = { businessName: 'BrandBridge', timeZone: 'Asia/Kolkata', password: 'chosen-by-me' };

  assert.equal((await stranger('POST', '/api/admin/login', { password: 'anything' })).status, 401);
  assert.deepEqual((await stranger('GET', '/api/admin/setup', undefined, outside)).body, { needed: true, codeNeeded: true, businessName: '' });
  assert.equal((await stranger('POST', '/api/admin/setup', details, outside)).status, 403);
  assert.equal((await stranger('POST', '/api/admin/setup', { ...details, code: 'guess' }, outside)).status, 403);
  assert.equal((await stranger('GET', '/api/admin/me')).status, 401);
  assert.equal(logged.length, 1);
  const code = /code: (\S+)$/.exec(logged[0])[1];

  const owner = browser();
  assert.equal((await owner('POST', '/api/admin/setup', { ...details, code, password: 'short' }, outside)).status, 400);
  assert.equal((await owner('POST', '/api/admin/setup', { ...details, code, businessName: ' ' }, outside)).status, 400);
  assert.equal((await owner('POST', '/api/admin/setup', { ...details, code }, outside)).status, 201);
  assert.equal((await owner('GET', '/api/admin/me')).status, 200, 'signed in straight away');
  assert.equal((await owner('GET', '/api/config')).body.businessName, 'BrandBridge');
  assert.deepEqual((await stranger('GET', '/api/admin/setup')).body, { needed: false, team: false, businessName: 'BrandBridge' });
  assert.equal((await stranger('POST', '/api/admin/setup', { ...details, code }, outside)).status, 409, 'only once');
});

test('the admin password can be changed, and signs out other admin browsers', async (t) => {
  const { admin, browser, db } = await startApp(t);
  const other = browser();
  await other('POST', '/api/admin/login', { password: ADMIN_PASSWORD });
  assert.equal((await admin('POST', '/api/admin/password', { current: 'wrong', next: 'my-new-password' })).status, 403);
  assert.equal((await admin('POST', '/api/admin/password', { current: ADMIN_PASSWORD, next: 'short' })).status, 400);
  assert.equal((await other('GET', '/api/admin/me')).status, 200);

  assert.equal((await admin('POST', '/api/admin/password', { current: ADMIN_PASSWORD, next: 'my-new-password' })).status, 200);
  assert.equal((await admin('GET', '/api/admin/me')).status, 200);
  assert.equal((await other('GET', '/api/admin/me')).status, 401);
  assert.equal((await other('POST', '/api/admin/login', { password: ADMIN_PASSWORD })).status, 401);
  assert.equal((await other('POST', '/api/admin/login', { password: 'my-new-password' })).status, 200);
  assert.ok(!JSON.stringify(await db.all('SELECT * FROM settings')).includes('my-new-password'), 'stored scrambled');
});

test('settings take effect at once, survive a restart, and never reveal keys', async (t) => {
  const { admin, order, retailer, sent, db } = await startWithRetailer(t);
  const put = (body) => admin('PUT', '/api/admin/settings', body);
  await order({ CAKE: 1 });
  const { body } = await put({ businessName: 'BB Foods', signInMessage: 'Welcome', maxQuantity: '20', nextOrderNumber: '5000', orderSubject: '{business}: {retailer} #{number}', resendKey: 'secret-key' });
  assert.deepEqual(body.settings.saved, { resendKey: true, smtpPassword: false, msg91Key: false });
  assert.ok(!JSON.stringify(body).includes('secret-key'));
  const config = (await retailer('GET', '/api/config')).body;
  assert.deepEqual([config.businessName, config.signInMessage, config.maxQuantity], ['BB Foods', 'Welcome', 20]);

  assert.equal((await order({ CAKE: 21 })).status, 400);
  assert.equal((await order({ CAKE: 20 })).body.order.number, 5000);
  assert.equal((await order({ CAKE: 1 })).body.order.number, 5001);
  await until(() => sent.some((mail) => mail.subject === 'BB Foods: Sharma Stores #5001'));

  const { openSettings } = await import('../server/settings.js');
  const reopened = await openSettings(db);
  assert.deepEqual([reopened.values.businessName, reopened.values.maxQuantity, reopened.values.resendKey], ['BB Foods', 20, 'secret-key']);
  await put({ resendKey: '' });
  assert.equal((await admin('GET', '/api/admin/settings')).body.settings.saved.resendKey, true, 'left empty keeps it');
  await put({ remove: ['resendKey'] });
  assert.equal((await admin('GET', '/api/admin/settings')).body.settings.saved.resendKey, false);
});

test('settings that would break the portal are refused, and nothing is saved', async (t) => {
  const { admin, order } = await startWithRetailer(t);
  await order({ CAKE: 1 });
  const before = (await admin('GET', '/api/admin/settings')).body;
  const cases = [
    [{ businessName: '' }, /Business name is required/],
    [{ timeZone: 'Mars/Base' }, /time zone/],
    [{ orderEmailTo: 'a@b.test, nope' }, /“nope” isn’t/],
    [{ emailFrom: 'Orders <nope>' }, /“nope” isn’t/],
    [{ emailService: 'resend' }, /Add the address orders go to/],
    [{ emailService: 'resend', orderEmailTo: 'a@b.test', emailFrom: 'a@b.test' }, /Add the Resend API key/],
    [{ emailService: 'pigeon' }, /how to send/],
    [{ orderSubject: 'Order {price}' }, /can’t use \{price\}/],
    [{ maxQuantity: 0 }, /whole number from 1/],
    [{ smsService: 'msg91' }, /Add the MSG91 auth key/],
    [{ smsService: 'msg91', msg91Key: 'k' }, /Add the MSG91 template ID/],
    [{ countryCode: 'IN' }, /Country code must be digits/],
    [{ codeMinutes: 0 }, /whole number from 2/],
    [{ codeSubject: '{number}' }, /can’t use \{number\}/],
    [{ passwordSignIn: 'no' }, /Reload the page/],
    [{ businessName: 'Changed', maxQuantity: '2.5' }, /whole number/],
    [{ nextOrderNumber: 1001 }, /higher than 1001/],
    [{ adminDays: 0 }, /whole number/],
  ];
  for (const [body, message] of cases) {
    const result = await admin('PUT', '/api/admin/settings', body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.match(result.body.error, message);
  }
  assert.deepEqual((await admin('GET', '/api/admin/settings')).body, before);
});

test('order steps can be renamed, added and removed, unless an order uses them', async (t) => {
  const { admin, order } = await startWithRetailer(t);
  await order({ CAKE: 1 });
  const steps = async () => (await admin('GET', '/api/config')).body.statuses;
  const put = (statuses) => admin('PUT', '/api/admin/settings', { statuses });
  const [first, , delivered, cancelled] = await steps();
  assert.equal((await put([{ ...first, label: 'Received' }, { label: 'Packed' }, delivered, cancelled])).status, 200);
  const [received, packed] = await steps();
  assert.deepEqual([received.key, received.label, packed.label], ['new', 'Received', 'Packed']);

  await admin('PATCH', '/api/admin/orders/1', { status: packed.key });
  assert.match((await admin('GET', '/api/admin/orders.csv')).body, /Sharma Stores,Packed,/);
  const refused = await put([received, delivered, cancelled]);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /1 order is marked Packed/);
  assert.equal((await put([received, delivered])).status, 400, 'cancelled always exists');
  assert.equal((await put([received, { ...packed, label: 'received' }, cancelled])).status, 400, 'names must differ');
});
