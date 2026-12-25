import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createSms, phoneDigits } from '../server/codes.js';
import { ADMIN_PASSWORD, startApp, startWithRetailer, until } from './helpers.js';

const codeIn = (message) => /^(\d{6}) is your BrandBridge sign-in code$/.exec(message.subject)?.[1];
const later = (code) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

/** A retailer with an email address and phone number, codes by email, and SMS codes kept in `texts`. */
async function start(t, { smsWorks = () => true } = {}) {
  const texts = [];
  const makeSms = (values) => (values.smsService === 'off' ? { kind: 'off' } : {
    kind: 'msg91',
    send: async (mobile, code) => {
      if (!smsWorks()) throw new Error('No balance');
      texts.push({ mobile, code });
    },
  });
  const ctx = await startWithRetailer(t, { makeSms });
  await ctx.admin('PUT', '/api/admin/settings', { smsService: 'msg91', msg91Key: 'k', msg91Template: 't' });
  const visitor = ctx.browser();
  /** Lets another code be asked for straight away. */
  const skipWait = () => ctx.db.run(`UPDATE sign_in_codes SET created_at = '${new Date(Date.now() - 60_000).toISOString()}'`);
  const ask = (contact, from = visitor) => from('POST', '/api/login/code', { contact });
  const enter = (id, code, extra = {}, from = visitor) => from('POST', '/api/login/code/check', { id, code, ...extra });
  return { ...ctx, texts, visitor, ask, enter, skipWait };
}

test('phone numbers written differently are the same number', () => {
  for (const typed of ['98200 00000', '9820000000', '098200-00000', '+91 98200 00000', '0091 9820000000', '919820000000']) {
    assert.equal(phoneDigits(typed, '91'), '919820000000', typed);
  }
  for (const typed of ['', 'sharma', '12345', '98200 0000', '98200 00000 / 98111 11111']) assert.equal(phoneDigits(typed, '91'), '', typed);
  assert.equal(phoneDigits('+1 415 555 0100', '91'), '14155550100');
});

test('a retailer signs in with a code by email, once', async (t) => {
  const { ask, enter, sent, visitor, browser, db } = await start(t);
  const asked = await ask('ASHA@sharma.test');
  assert.equal(asked.status, 200);
  const mail = await until(() => sent.find(codeIn));
  const code = codeIn(mail);
  assert.deepEqual(mail.to, ['asha@sharma.test']);
  assert.match(mail.text, /works for 10 minutes/);
  assert.ok(!JSON.stringify(asked.body).includes(code), 'the browser is never told the code');
  assert.ok(!JSON.stringify(await db.all('SELECT * FROM sign_in_codes')).includes(code), 'stored scrambled');

  assert.equal((await enter(asked.body.id, later(code))).status, 401);
  assert.equal((await visitor('GET', '/api/me')).status, 401);
  const result = await enter(asked.body.id, `${code.slice(0, 3)} ${code.slice(3)}`);
  assert.deepEqual([result.status, result.body.retailer.name], [200, 'Sharma Stores']);
  assert.equal((await visitor('GET', '/api/me')).body.retailer.name, 'Sharma Stores');
  assert.equal((await enter(asked.body.id, code, {}, browser())).status, 401, 'a used code is worthless');
});

test('a retailer signs in with a code by SMS, however the number is typed', async (t) => {
  const { ask, enter, texts } = await start(t);
  const { body } = await ask('+91 98200-00000');
  await until(() => texts.length);
  assert.equal(texts[0].mobile, '919820000000');
  assert.equal((await enter(body.id, texts[0].code)).status, 200);
});

test('the page never says who is registered', async (t) => {
  const { ask, enter, sent, texts, browser } = await start(t);
  const known = await ask('asha@sharma.test');
  const unknown = await ask('stranger@elsewhere.test');
  assert.deepEqual([unknown.status, Object.keys(unknown.body), unknown.body.wait], [known.status, Object.keys(known.body), known.body.wait]);
  await ask('99999 99999');
  await until(() => sent.some(codeIn));
  assert.deepEqual([sent.filter(codeIn).length, texts.length], [1, 0]);
  for (const contact of ['asha@sharma.test', 'stranger@elsewhere.test']) {
    assert.match((await ask(contact, browser())).body.error, /^Wait \d+ seconds/, 'both have to wait');
  }
  assert.equal((await enter(unknown.body.id, '123456')).body.error, (await enter(known.body.id, '12345')).body.error);
  assert.match((await ask('sharma')).body.error, /isn’t a complete phone number/);
});

test('codes can’t be guessed: five tries each, and a limit on how many are sent', async (t) => {
  const { ask, enter, sent, skipWait, visitor } = await start(t);
  const { body } = await ask('asha@sharma.test');
  const code = codeIn(await until(() => sent.find(codeIn)));
  const guesses = await Promise.all(Array.from({ length: 12 }, () => enter(body.id, later(code))));
  assert.equal(guesses.filter((guess) => /isn’t right/.test(guess.body.error)).length, 5, 'even all at once');
  assert.match((await enter(body.id, code)).body.error, /tried too many times/);
  assert.equal((await visitor('GET', '/api/me')).status, 401);

  for (let i = 0; i < 4; i += 1) { await skipWait(); assert.equal((await ask('asha@sharma.test')).status, 200); }
  await skipWait();
  assert.match((await ask('asha@sharma.test')).body.error, /too many codes/);
});

test('an old code stops working', async (t) => {
  const { ask, enter, sent, db } = await start(t);
  const { body } = await ask('asha@sharma.test');
  const code = codeIn(await until(() => sent.find(codeIn)));
  await db.run(`UPDATE sign_in_codes SET expires_at = '2020-01-01T00:00:00.000Z'`);
  assert.match((await enter(body.id, code)).body.error, /has expired/);
});

test('an owner with several shops chooses one, and can’t choose anyone else’s', async (t) => {
  const { admin, ask, enter, texts, visitor, browser } = await start(t);
  await admin('POST', '/api/admin/retailers', { name: 'Sharma Annex', phone: '09820000000', address: 'T. Nagar', customer_code: '200' });
  await admin('POST', '/api/admin/retailers', { name: 'Gupta', phone: '98111 11111' });
  const { retailers } = (await admin('GET', '/api/admin/retailers')).body;
  const idOf = (name) => retailers.find((r) => r.name === name).id;
  const { body } = await ask('9820000000');
  const { code } = await until(() => texts[0]);

  const choice = await enter(body.id, code);
  assert.deepEqual(choice.body.shops.map((shop) => shop.name), ['Sharma Annex', 'Sharma Stores']);
  assert.equal((await visitor('GET', '/api/me')).status, 401, 'not signed in until one is chosen');
  assert.ok((await enter(body.id, code, { shop: idOf('Gupta') })).body.shops, 'asked again');
  assert.equal((await visitor('GET', '/api/me')).status, 401);
  assert.equal((await enter(body.id, code, { shop: idOf('Sharma Annex') })).body.retailer.customer_code, '200');
  assert.equal((await visitor('GET', '/api/me')).body.retailer.name, 'Sharma Annex');
  assert.equal((await enter(body.id, code, { shop: idOf('Sharma Stores') }, browser())).status, 401);
});

test('passwords work with a username, email or phone, and can be switched off', async (t) => {
  const { admin, browser, visitor } = await start(t);
  const login = (username, password = '482913', from = visitor) => from('POST', '/api/login', { username, password });
  for (const typed of ['sharma', 'Asha@Sharma.test', '098200 00000']) assert.equal((await login(typed)).body.retailer.name, 'Sharma Stores', typed);
  for (const typed of ['sharma', 'asha@sharma.test', 'nobody']) assert.equal((await login(typed, 'wrong-one')).status, 401, typed);

  // Added without a password, so only a code will do.
  await admin('POST', '/api/admin/retailers', { name: 'Gupta', email: 'gupta@shop.test' });
  assert.equal((await login('gupta', 'anything')).status, 401);

  const setting = (body) => admin('PUT', '/api/admin/settings', body);
  await setting({ passwordSignIn: false });
  assert.deepEqual((await browser()('GET', '/api/config')).body.signIn, { email: true, sms: true, password: false });
  assert.equal((await login('sharma')).status, 403);
  // With no way to send codes, nobody could get in, so passwords come back.
  await setting({ emailCodes: false, smsService: 'off' });
  assert.deepEqual((await browser()('GET', '/api/config')).body.signIn, { email: false, sms: false, password: true });
  assert.equal((await login('sharma')).status, 200);
  assert.match((await visitor('POST', '/api/login/code', { contact: 'asha@sharma.test' })).body.error, /aren’t being sent yet/);
});

test('the admin sees codes that can’t be sent, and can test sending', async (t) => {
  let working = false;
  const { admin, ask, sent, texts } = await start(t, { smsWorks: () => working });
  const failures = async () => (await admin('GET', '/api/admin/me')).body.failedCodes;
  assert.equal((await ask('98200 00000')).status, 200);
  await until(async () => (await failures()).count === 1);
  assert.equal((await failures()).error, 'No balance');

  const testCode = (contact) => admin('POST', '/api/admin/test-code', { contact });
  assert.deepEqual([(await testCode('98111 11111')).status, (await testCode('98111 11111')).body.error], [502, 'No balance']);
  working = true;
  assert.equal((await testCode('98111 11111')).status, 200);
  assert.equal(texts[0].mobile, '919811111111');
  assert.equal((await testCode('me@office.test')).status, 200);
  assert.deepEqual(sent.find(codeIn).to, ['me@office.test']);
});

test('MSG91 gets the details it needs, and its refusals are noticed', async (t) => {
  const seen = [];
  let reply = [200, { type: 'success', request_id: 'x' }];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, url: new URL(req.url, 'http://x'), key: req.headers.authkey });
    res.writeHead(reply[0], { 'Content-Type': 'application/json' }).end(JSON.stringify(reply[1]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const fetcher = (url, options) => fetch(url.replace('https://control.msg91.com', `http://127.0.0.1:${server.address().port}`), options);
  const sms = createSms({ smsService: 'msg91', msg91Key: 'the-key', msg91Template: 'tpl', codeMinutes: 10 }, { fetcher });

  await sms.send('919820000000', '012345');
  const [{ method, url, key }] = seen;
  assert.deepEqual([method, url.pathname, key], ['POST', '/api/v5/otp', 'the-key']);
  assert.deepEqual(Object.fromEntries(url.searchParams), { template_id: 'tpl', mobile: '919820000000', otp: '012345', otp_expiry: '10' });
  assert.ok(!url.search.includes('the-key'), 'the key stays out of web addresses');
  reply = [200, { type: 'error', message: 'Template ID is invalid' }];
  await assert.rejects(sms.send('919820000000', '012345'), /Template ID is invalid/);
  assert.equal(createSms({ smsService: 'off' }).kind, 'off');
});

test('one shop’s wrong attempts don’t lock out shops elsewhere', async (t) => {
  const { browser, admin } = await startApp(t);
  await admin('POST', '/api/admin/retailers', { name: 'A', username: 'a1', password: '123456' });
  // As Render sends it: the visitor's own address first, then its proxies.
  const from = (address) => ({ 'X-Forwarded-For': `${address}, 10.0.0.1` });
  const login = (username, password, address) => browser()('POST', '/api/login', { username, password }, from(address));
  for (let i = 0; i < 30; i += 1) await login(`guess${i}`, 'wrong-one', '203.0.113.9');
  assert.equal((await login('a1', '123456', '203.0.113.9')).status, 429);
  assert.equal((await login('a1', '123456', '198.51.100.7')).status, 200);
});

test('a stranger’s wrong passwords don’t lock the admin or a retailer out', async (t) => {
  const { browser, admin } = await startApp(t);
  await admin('POST', '/api/admin/retailers', { name: 'A', username: 'a1', password: '123456' });
  const from = (address) => ({ 'X-Forwarded-For': address });
  const signIns = [
    (who, password, address) => who('POST', '/api/admin/login', { password: password ?? ADMIN_PASSWORD }, from(address)),
    (who, password, address) => who('POST', '/api/login', { username: 'a1', password: password ?? '123456' }, from(address)),
  ];
  for (const signIn of signIns) {
    const owner = browser();
    assert.equal((await signIn(owner, undefined, '198.51.100.1')).status, 200);
    const stranger = browser();
    for (let i = 0; i < 10; i += 1) assert.equal((await signIn(stranger, 'wrong-one', '203.0.113.9')).status, 401);
    assert.equal((await signIn(stranger, undefined, '203.0.113.9')).status, 429, 'the stranger is blocked');
    assert.equal((await signIn(browser(), undefined, '198.51.100.2')).status, 200, 'a new browser elsewhere isn’t');

    // Guessing from many addresses reaches the limit for everyone together, except browsers that signed in before.
    for (let i = 0; i < 40; i += 1) await signIn(browser(), 'wrong-one', `192.0.2.${i}`);
    assert.equal((await signIn(browser(), undefined, '198.51.100.3')).status, 429);
    assert.equal((await signIn(owner, undefined, '203.0.113.9')).status, 200, 'even at the stranger’s address');

    // That browser has a limit too, and a made-up mark counts for nothing.
    const forged = { ...from('198.51.100.4'), Cookie: 'admin_device=a.b; retailer_device=a.b' };
    assert.equal((await signIn((method, path, body, headers) => browser()(method, path, body, { ...headers, ...forged }), undefined, '')).status, 429);
    for (let i = 0; i < 10; i += 1) assert.equal((await signIn(owner, 'wrong-one', '198.51.100.1')).status, 401);
    assert.equal((await signIn(owner, undefined, '198.51.100.1')).status, 429);
  }
});
