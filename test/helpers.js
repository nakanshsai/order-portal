import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createClient } from '@libsql/client';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { createMailer, createTransport } from '../server/email.js';
import { openSettings } from '../server/settings.js';

export const ADMIN_PASSWORD = 'test-admin-password';
export const quiet = { error() {}, warn() {}, log() {} };

/**
 * Starts the real app on a free port with its own empty database. `realEmail` sends as the settings
 * say. Setting `fault.error` in the result makes the database fail with it, for `fault.times` tries.
 */
export async function startApp(t, { transport, makeSms, realEmail = false, setUp = true, log = quiet, now } = {}) {
  const sent = [];
  transport ??= { kind: 'smtp', to: ['owner@example.test'], send: async (message) => { sent.push(message); } };
  const fault = { error: null, times: Infinity }; // `on` limits it to 'execute' or 'batch', and `after` lets the work happen first.
  const client = createClient({ url: `file:${join(mkdtempSync(join(tmpdir(), 'orders-')), 'test.db').replaceAll('\\', '/')}` });
  const failing = (kind, run) => async (...args) => {
    if (!fault.error || fault.times <= 0 || (fault.on && fault.on !== kind)) return run(...args);
    fault.times -= 1;
    if (fault.after) await run(...args);
    throw fault.error;
  };
  const db = await openDb({ client: {
    execute: failing('execute', (statement) => client.execute(statement)),
    batch: failing('batch', (statements, mode) => client.batch(statements, mode)),
    close: () => client.close(),
  } });
  const settings = await openSettings(db);
  const mailer = createMailer({ db, settings, makeTransport: realEmail ? createTransport : () => transport, log });
  const app = createApp({ db, mailer, settings, makeSms, log, now });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); db.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  /** A separate browser: keeps its own cookies. */
  const browser = () => {
    const jar = new Map();
    return async (method, path, body, headers = {}) => {
      const response = await fetch(base + path, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...headers,
        },
        body: body && JSON.stringify(body),
      });
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        jar.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
      }
      const raw = await response.text();
      const json = response.headers.get('content-type')?.includes('json');
      return { status: response.status, body: json ? JSON.parse(raw) : raw, headers: response.headers };
    };
  };

  const admin = browser();
  if (setUp) await admin('POST', '/api/admin/setup', { businessName: 'BrandBridge', timeZone: 'Asia/Kolkata', password: ADMIN_PASSWORD });
  return { db, mailer, settings, sent, browser, admin, fault, base };
}

/** The app plus three products and one signed-in retailer. */
export async function startWithRetailer(t, options) {
  const ctx = await startApp(t, options);
  await ctx.admin('POST', '/api/admin/products/import', {
    table: 'SKU,Name,Category,Unit\nCAKE,Cake,Bakery,pcs\nBISC,Biscuit,Bakery,pack\nMILK,Milk,Dairy,litre',
  });
  await ctx.admin('POST', '/api/admin/retailers', { name: 'Sharma Stores', username: 'sharma', password: '482913', phone: '98200 00000', email: 'asha@sharma.test' });
  const retailer = ctx.browser();
  await retailer('POST', '/api/login', { username: 'sharma', password: '482913' });
  const { products } = (await retailer('GET', '/api/products')).body;
  const product = Object.fromEntries(products.map((p) => [p.sku, p.id]));
  const order = (lines, extra = {}) => retailer('POST', '/api/orders', {
    requestId: randomUUID(),
    items: Object.entries(lines).map(([sku, qty]) => ({ productId: product[sku], qty })),
    ...extra,
  });
  return { ...ctx, retailer, product, order };
}

export async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
