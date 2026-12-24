import assert from 'node:assert/strict';
import test from 'node:test';
import { SMTPServer } from 'smtp-server';
import { buildOrderEmail, createTransport } from '../server/email.js';
import { startWithRetailer, until } from './helpers.js';

const row = {
  id: 1, number: 1001, retailer_name: 'A & B <Stores>', retailer_email: '', retailer_phone: '', retailer_address: '', note: '<script>x</script>',
  created_at: '2026-12-23T19:30:00.000Z',
};

test('the email uses local time and escapes what people typed', () => {
  const mail = buildOrderEmail(row, [{ name: '<b>Milk</b>', sku: 'M', unit: 'l', qty: 3 }], { timeZone: 'Asia/Kolkata', orderSubject: 'Order {number} from {retailer}, {date}' });
  assert.equal(mail.subject, 'Order 1001 from A & B <Stores>, 24 Dec 2026');
  assert.match(mail.text, /1:00 am/);
  assert.ok(!mail.html.includes('<script>') && !mail.html.includes('<b>Milk'));
});

test('an order reaches a real SMTP server', async (t) => {
  const received = [];
  const smtp = new SMTPServer({
    authOptional: true, disabledCommands: ['STARTTLS'], logger: false,
    onData(stream, session, done) {
      let raw = '';
      stream.on('data', (chunk) => { raw += chunk; });
      stream.on('end', () => { received.push({ raw, to: session.envelope.rcptTo.map((r) => r.address) }); done(); });
    },
  });
  await new Promise((resolve) => smtp.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => smtp.close(resolve)));

  const { order, admin } = await startWithRetailer(t, { realEmail: true });
  const saved = await admin('PUT', '/api/admin/settings', {
    emailService: 'smtp', orderEmailTo: 'owner@example.test, store@example.test', emailFrom: 'Orders <orders@example.test>',
    smtpHost: '127.0.0.1', smtpPort: String(smtp.server.address().port),
  });
  assert.equal(saved.status, 200);
  assert.equal((await admin('GET', '/api/admin/me')).body.emailMode, 'smtp', 'without a restart');
  await order({ CAKE: 2, BISC: 1, MILK: 3 });
  const [mail, copy] = await until(() => received.length === 2 && received);
  assert.deepEqual(mail.to, ['owner@example.test', 'store@example.test']);
  assert.match(mail.raw, /^Subject: Order 1001 from Sharma Stores, \d+ \w+ 2\d{3}/m);
  assert.match(mail.raw, /^Reply-To: asha@sharma\.test/m);
  assert.deepEqual(copy.to, ['asha@sharma.test']);
  assert.match(copy.raw, /^Subject: Your BrandBridge order 1001/m);
  assert.match(mail.raw, /Cake \(CAKE\): 2 pcs/);
});

test('a failed email keeps the order, warns the admin, is retried when due, and can be sent again', async (t) => {
  let working = false;
  const calls = [];
  const transport = { kind: 'resend', to: ['owner@example.test'], send: async (message, key) => {
    calls.push({ to: message.to[0], key });
    if (!working && message.to[0] === 'owner@example.test') throw new Error('Mailbox is down');
  } };
  const toOwner = () => calls.filter((call) => call.to === 'owner@example.test');
  const { order, admin, db, mailer } = await startWithRetailer(t, { transport });
  assert.equal((await order({ CAKE: 1 })).status, 201);
  const current = async () => (await admin('GET', '/api/admin/orders')).body.orders[0];
  const warned = async () => (await admin('GET', '/api/admin/me')).body.failedEmails;

  // The retailer's copy still goes out when the owner's email fails.
  const failed = await until(async () => { const o = await current(); return o.emails.copy.status === 'sent' && o; });
  assert.deepEqual([failed.emails.order.status, failed.emails.order.error], ['failed', 'Mailbox is down']);
  assert.equal(await warned(), 1);
  assert.equal((await admin('GET', '/api/admin/orders?email=failed')).body.orders.length, 1);
  await admin('PATCH', '/api/admin/orders/1', { status: 'confirmed' });
  assert.equal(await warned(), 0, 'a confirmed order has been seen');
  await admin('PATCH', '/api/admin/orders/1', { status: 'new' });

  working = true;
  await mailer.retryDue();
  assert.equal(toOwner().length, 1, 'waits before retrying');
  await db.run(`UPDATE order_emails SET next_at = '2020-01-01T00:00:00.000Z'`);
  await Promise.all([mailer.retryDue(), mailer.retryDue()]);
  assert.equal(toOwner().length, 2, 'two retry runs send one email');
  assert.equal(toOwner()[0].key, toOwner()[1].key, 'a retry can never arrive twice');
  assert.equal(await warned(), 0);
  assert.equal(calls.length, 3, 'the copy that arrived is not sent again');

  const again = await admin('POST', '/api/admin/orders/1/email', { kind: 'order' });
  assert.equal(again.body.order.emails.order.status, 'sent');
  assert.notEqual(toOwner()[2].key, toOwner()[1].key, 'sending by hand really sends');
});

test('a retailer without an email gets no copy, until the admin adds an address', async (t) => {
  const { order, admin, sent, retailer } = await startWithRetailer(t);
  const [{ id }] = (await admin('GET', '/api/admin/retailers')).body.retailers;
  const details = { name: 'Sharma Stores', username: 'sharma' };
  await admin('PUT', `/api/admin/retailers/${id}`, details);
  assert.equal((await order({ CAKE: 1 })).body.copyTo, '');
  await until(() => sent.length);
  const [saved] = (await admin('GET', '/api/admin/orders')).body.orders;
  assert.equal(saved.emails.copy, undefined);
  assert.equal(sent[0].replyTo, undefined);

  const refused = await admin('POST', '/api/admin/orders/1/email', { kind: 'copy' });
  assert.equal(refused.status, 400);
  await admin('PUT', `/api/admin/retailers/${id}`, { ...details, email: 'new@sharma.test' });
  const copied = await admin('POST', '/api/admin/orders/1/email', { kind: 'copy' });
  assert.deepEqual([copied.body.order.emails.copy.status, copied.body.order.emails.copy.recipient], ['sent', 'new@sharma.test']);
  assert.deepEqual(sent.at(-1).to, ['new@sharma.test']);
  assert.equal((await retailer('GET', '/api/orders')).body.orders[0].emails, undefined, 'retailers don’t see email states');
});

test('Resend gets the right request, and its refusal reason is kept', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return calls.length === 1 ? Response.json({ id: 'x' }) : Response.json({ message: 'Quota used up' }, { status: 429 });
  });
  const transport = createTransport({ emailService: 'resend', orderEmailTo: 'hello@example.test', emailFrom: 'sender@example.test', resendKey: 'test-key' });
  const message = { from: transport.from, to: transport.to, replyTo: ['asha@sharma.test'], subject: 'S', text: 'T', html: 'H' };
  await transport.send(message, 'abc-order');
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].options.headers['Idempotency-Key'], 'abc-order');
  assert.deepEqual(JSON.parse(calls[0].options.body),
    { from: 'sender@example.test', to: ['hello@example.test'], reply_to: ['asha@sharma.test'], subject: 'S', text: 'T', html: 'H' });
  await assert.rejects(transport.send(message, 'k'), /429.*Quota used up/);
});

test('before email is set up, every email can be read but none is sent, then or later', async (t) => {
  const { order, admin, db, mailer } = await startWithRetailer(t, { realEmail: true });
  await admin('PUT', '/api/admin/settings', { orderEmailTo: 'hello@example.test', emailFrom: 'sender@example.test' });
  assert.equal((await order({ CAKE: 2 }, { note: '<img src=x onerror=alert(1)>' })).body.copyTo, '', 'no false promise of an email');
  const emails = await until(async () => {
    const list = (await admin('GET', '/api/admin/emails')).body.emails;
    return list.length === 2 && list.every((e) => e.status === 'preview') && list;
  });
  assert.deepEqual(emails.map((e) => [e.kind, e.from, e.to, e.replyTo]), [
    ['copy', 'sender@example.test', ['asha@sharma.test'], ['hello@example.test']],
    ['order', 'sender@example.test', ['hello@example.test'], ['asha@sharma.test']],
  ]);
  assert.match(emails[1].subject, /^Order 1001 from Sharma Stores, /);

  const message = await admin('GET', `/api/admin/emails/${emails[1].id}/message`);
  assert.match(message.headers.get('content-type'), /html/);
  assert.match(message.headers.get('content-security-policy'), /default-src 'none'.*sandbox/);
  assert.match(message.body, /Cake/);
  assert.ok(!message.body.includes('<img'));
  assert.equal((await admin('GET', '/api/admin/emails/99/message')).status, 404);

  // Setting up email later must not send a pile of old test orders.
  const sent = [];
  t.mock.method(globalThis, 'fetch', ((real) => async (url, options) => {
    if (!String(url).startsWith('https://api.resend.com')) return real(url, options);
    sent.push(JSON.parse(options.body));
    return Response.json({ id: 'x' });
  })(globalThis.fetch));
  assert.equal((await admin('PUT', '/api/admin/settings', { emailService: 'resend', resendKey: 'test-key' })).status, 200);
  await db.run(`UPDATE order_emails SET next_at = '2020-01-01T00:00:00.000Z'`);
  await mailer.retryDue();
  assert.equal(sent.length, 0);
  await mailer.resend(1, 'order');
  assert.equal(sent.length, 1, 'but one can still be sent by hand');

  // What was sent stays on record when the wording changes. Unsent emails follow the new wording.
  await admin('PUT', '/api/admin/settings', { orderSubject: 'New {number}', copySubject: 'Copy {number} from {business}' });
  const subjects = (await admin('GET', '/api/admin/emails')).body.emails.map((e) => e.subject);
  assert.equal(subjects[0], 'Copy 1001 from BrandBridge');
  assert.match(subjects[1], /^Order 1001 from Sharma Stores, /);
});
