import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { randomPassword } from '../public/js/password.js';
import { createAuth, hashPassword } from './auth.js';
import { parseTable, toCsv } from './csv.js';
import { isUniqueError } from './db.js';
import { emailAddress, HttpError, id, text } from './http.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const PAGE = 100;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function createApp({ db, mailer, settings, log = console }) {
  const app = express();
  const auth = createAuth({ db, settings, log });
  const marks = (list) => list.map(() => '?').join(', ');

  const localDate = (date) => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: settings.values.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(date);
    const part = (type) => parts.find((p) => p.type === type).value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const isStatus = (key) => settings.values.statuses.some((status) => status.key === key);
  const statusLabel = (key) => settings.values.statuses.find((status) => status.key === key)?.label ?? key;
  const readDate = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new HttpError(400, 'Dates must look like 2026-01-31.');
    }
    return value;
  };

  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Hosting services put one proxy in front of the app.
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    next();
  });

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  const api = express.Router();
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.get('sec-fetch-site') === 'cross-site') {
      throw new HttpError(403, 'This request came from another website.');
    }
    next();
  });
  api.use(express.json({ limit: '1mb' }));
  api.use((req, res, next) => { req.body ??= {}; next(); });

  /** Adds each order's products and email states. */
  async function withDetails(orders) {
    if (!orders.length) return [];
    const ids = orders.map((order) => order.id);
    const [items, emails] = await Promise.all([
      db.all(`SELECT order_id, product_id, sku, name, unit, qty FROM order_items
              WHERE order_id IN (${marks(ids)}) ORDER BY id`, ids),
      db.all(`SELECT order_id, kind, recipient, status, error FROM order_emails WHERE order_id IN (${marks(ids)})`, ids),
    ]);
    const itemsByOrder = Map.groupBy(items, (item) => item.order_id);
    const emailsByOrder = Map.groupBy(emails, (email) => email.order_id);
    return orders.map(({ request_id, ...order }) => ({
      ...order,
      items: (itemsByOrder.get(order.id) ?? []).map(({ order_id, ...item }) => item),
      emails: Object.fromEntries((emailsByOrder.get(order.id) ?? []).map(({ order_id, kind, ...email }) => [kind, email])),
    }));
  }

  const forRetailer = ({ id, number, status, note, order_date, created_at, items }) =>
    ({ id, number, status, note, order_date, created_at, items });

  // ---- Retailers placing orders ----

  api.get('/config', (req, res) => {
    const { businessName, signInMessage, statuses, maxQuantity } = settings.values;
    res.json({ businessName, signInMessage, statuses, maxQuantity });
  });

  api.post('/login', async (req, res) => {
    const username = text(req.body.username, 'Username', { max: 80, required: true });
    const password = text(req.body.password, 'Password', { max: 80, required: true });
    const retailer = await auth.signInRetailer(req, res, username, password);
    res.json({ retailer: { name: retailer.name, username: retailer.username } });
  });
  api.post('/logout', auth.signOut('retailer'));

  api.get('/me', auth.requireRetailer, (req, res) =>
    res.json({ retailer: { name: req.retailer.name, username: req.retailer.username } }));

  api.get('/products', auth.requireRetailer, async (req, res) => {
    res.json({ products: await db.all(
      `SELECT id, sku, name, category, unit FROM products WHERE active = 1
       ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE`) });
  });

  api.get('/orders', auth.requireRetailer, async (req, res) => {
    const orders = await db.all('SELECT * FROM orders WHERE retailer_id = ? ORDER BY id DESC LIMIT 50', [req.retailer.id]);
    res.json({ orders: (await withDetails(orders)).map(forRetailer) });
  });

  api.post('/orders', auth.requireRetailer, async (req, res) => {
    const { retailer } = req;
    const { requestId, items } = req.body;
    if (typeof requestId !== 'string' || !UUID.test(requestId)) throw new HttpError(400, 'Reload the page and try again.');
    const note = text(req.body.note, 'Note', { max: 500, multiline: true });
    if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'Add a quantity to at least one product.');
    if (items.length > 1000) throw new HttpError(400, 'An order can have at most 1,000 products.');

    const { maxQuantity, orderNumberFrom } = settings.values;
    const quantities = new Map();
    for (const item of items) {
      const { productId, qty } = item ?? {};
      if (!Number.isSafeInteger(productId) || quantities.has(productId)) throw new HttpError(400, 'Reload the page and try again.');
      if (!Number.isInteger(qty) || qty < 1 || qty > maxQuantity) {
        throw new HttpError(400, `Quantities must be whole numbers from 1 to ${maxQuantity}.`);
      }
      quantities.set(productId, qty);
    }

    // The same request sent twice (double tap, weak signal) returns the first order.
    const findExisting = () =>
      db.get('SELECT * FROM orders WHERE request_id = ? AND retailer_id = ?', [requestId, retailer.id]);
    const reply = async (order, status) => res.status(status).json({
      order: forRetailer((await withDetails([order]))[0]),
      copyTo: mailer.kind === 'preview' ? '' : order.retailer_email,
    });

    const existing = await findExisting();
    if (existing) return reply(existing, 200);

    const ids = [...quantities.keys()];
    const products = await db.all(
      `SELECT id, sku, name, unit FROM products WHERE active = 1 AND id IN (${marks(ids)})
       ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE`, ids);
    if (products.length !== ids.length) {
      const found = new Set(products.map((p) => p.id));
      throw new HttpError(409, 'Some products are no longer available. They’ve been taken off your slip. Check it and place the order again.',
        { unavailable: ids.filter((productId) => !found.has(productId)) });
    }

    const now = new Date();
    const emails = [['order', ''], ...(retailer.email ? [['copy', retailer.email]] : [])];
    try {
      await db.batch([
        {
          sql: `INSERT INTO orders (number, request_id, retailer_id, retailer_name, retailer_email, retailer_phone, retailer_address,
                                    note, order_date, created_at)
                VALUES ((SELECT MAX(?, COALESCE(MAX(number), 0) + 1) FROM orders), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [orderNumberFrom, requestId, retailer.id, retailer.name, retailer.email, retailer.phone, retailer.address,
            note, localDate(now), now.toISOString()],
        },
        ...products.map((product) => ({
          sql: `INSERT INTO order_items (order_id, product_id, sku, name, unit, qty)
                SELECT id, ?, ?, ?, ?, ? FROM orders WHERE request_id = ?`,
          args: [product.id, product.sku, product.name, product.unit, quantities.get(product.id), requestId],
        })),
        ...emails.map(([kind, recipient]) => ({
          sql: `INSERT INTO order_emails (order_id, kind, recipient, next_at)
                SELECT id, ?, ?, ? FROM orders WHERE request_id = ?`,
          args: [kind, recipient, now.toISOString(), requestId],
        })),
      ]);
    } catch (error) {
      const winner = isUniqueError(error) && (await findExisting());
      if (!winner) throw error;
      return reply(winner, 200);
    }

    const order = await findExisting();
    await reply(order, 201);
    // The order is already saved, so a slow or failing email never holds up the retailer.
    mailer.deliverOrder(order.id).catch((error) => log.error('Email delivery error:', error));
  });

  // ---- Admin ----

  api.get('/admin/setup', async (req, res) => {
    res.json({ ...await auth.setupState(req), businessName: settings.values.businessName });
  });

  // The first visit to a new portal: name the business and choose the admin password.
  api.post('/admin/setup', async (req, res) => {
    const { code, password, timeZone, businessName = settings.values.businessName } = req.body;
    await auth.checkSetup(req, code);
    const changes = await settings.check({ businessName, timeZone });
    await auth.createAdmin(req, res, password);
    await settings.save(changes);
    res.status(201).json({ ok: true });
  });

  api.post('/admin/login', async (req, res) => {
    const { password } = req.body;
    if (typeof password !== 'string' || !password) throw new HttpError(400, 'Password is required.');
    await auth.signInAdmin(req, res, password);
    res.json({ ok: true });
  });
  api.post('/admin/logout', auth.signOut('admin'));

  const admin = express.Router();
  admin.use(auth.requireAdmin);
  api.use('/admin', admin);

  async function savingUnique(message, save) {
    try {
      return await save();
    } catch (error) {
      if (isUniqueError(error)) throw new HttpError(409, message);
      throw error;
    }
  }

  /** Reads a list pasted from a spreadsheet, finding each column by its heading. */
  function readTable({ table, headings, required, read, key }) {
    if (typeof table !== 'string' || !table.trim()) throw new HttpError(400, 'Paste your list first.');
    const [header, ...rows] = parseTable(table);
    const column = Object.fromEntries(Object.entries(headings).map(([name, aliases]) =>
      [name, header.findIndex((cell) => aliases.includes(cell.toLowerCase()))]));
    if (required.some((name) => column[name] < 0)) {
      throw new HttpError(400, `The first row must be headings, including ${required.map((name) => headings[name][0]).join(' and ')}.`);
    }
    const seen = new Set();
    const list = [];
    // Downloads put ' in front of text that Excel would run as a formula.
    const cellText = (cell) => (cell ?? '').replace(/^'(?=[=+\-@])/, '');
    rows.forEach((row, index) => {
      if (row.every((cell) => !cell)) return;
      try {
        const item = read(Object.fromEntries(Object.keys(headings).map((name) => [name, cellText(row[column[name]])])));
        const unique = item[key].toLowerCase();
        if (seen.has(unique)) throw new HttpError(400, `${item[key]} appears twice in this list.`);
        seen.add(unique);
        list.push(item);
      } catch (error) {
        if (error instanceof HttpError) error.message = `Row ${index + 2}: ${error.message}`;
        throw error;
      }
    });
    if (!list.length) throw new HttpError(400, 'There’s nothing below the heading row.');
    // Columns missing from the pasted list keep their current values.
    return { list, has: (name) => column[name] >= 0 };
  }

  /** Reads a Yes or No cell. Empty means "leave it as it is". */
  function readYesNo(value) {
    const word = value.toLowerCase();
    if (!word) return null;
    if (['yes', 'y', 'true', '1', 'active'].includes(word)) return 1;
    if (['no', 'n', 'false', '0', 'inactive'].includes(word)) return 0;
    throw new HttpError(400, 'Active must be Yes or No.');
  }

  function sendCsv(res, name, rows) {
    res.type('text/csv').attachment(name).send(toCsv(rows));
  }

  admin.get('/me', async (req, res) => {
    // Once an order is confirmed someone has seen it, so its failed email no longer needs a warning.
    const { failed } = await db.get(
      `SELECT COUNT(*) AS failed FROM order_emails e JOIN orders o ON o.id = e.order_id
       WHERE e.kind = 'order' AND e.status = 'failed' AND o.status = 'new'`);
    res.json({ emailMode: mailer.kind, failedEmails: failed, today: localDate(new Date()) });
  });

  // -- Settings --

  admin.get('/settings', async (req, res) => res.json({ settings: await settings.view() }));

  admin.put('/settings', async (req, res) => {
    await settings.save(await settings.check(req.body));
    res.json({ settings: await settings.view() });
  });

  admin.post('/password', async (req, res) => {
    await auth.changeAdminPassword(req, res, req.body.current, req.body.next);
    res.json({ ok: true });
  });

  // -- Orders --

  function orderFilter(query) {
    const where = ['1 = 1'];
    const args = [];
    if (query.from) { where.push('order_date >= ?'); args.push(readDate(query.from)); }
    if (query.to) { where.push('order_date <= ?'); args.push(readDate(query.to)); }
    if (query.retailer) { where.push('retailer_id = ?'); args.push(id(query.retailer)); }
    if (query.status) {
      if (!isStatus(query.status)) throw new HttpError(400, 'Unknown order status.');
      where.push('status = ?');
      args.push(query.status);
    }
    if (query.email === 'failed') {
      where.push(`id IN (SELECT order_id FROM order_emails WHERE kind = 'order' AND status = 'failed')`);
    }
    return { where, args };
  }

  admin.get('/orders', async (req, res) => {
    const { where, args } = orderFilter(req.query);
    if (req.query.before) { where.push('id < ?'); args.push(id(req.query.before)); }
    const rows = await db.all(
      `SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${PAGE + 1}`, args);
    res.json({ orders: await withDetails(rows.slice(0, PAGE)), more: rows.length > PAGE });
  });

  admin.get('/orders.csv', async (req, res) => {
    const { where, args } = orderFilter(req.query);
    const rows = await db.all(
      `SELECT o.number, o.order_date, o.retailer_name, o.status, o.note, i.sku, i.name, i.unit, i.qty
       FROM (SELECT * FROM orders WHERE ${where.join(' AND ')}) o JOIN order_items i ON i.order_id = o.id
       ORDER BY o.id, i.id`, args);
    sendCsv(res, 'orders.csv', [
      ['Order', 'Date', 'Retailer', 'Status', 'SKU', 'Product', 'Quantity', 'Unit', 'Note'],
      ...rows.map((r) => [r.number, r.order_date, r.retailer_name, statusLabel(r.status), r.sku, r.name, r.qty, r.unit, r.note]),
    ]);
  });

  async function sendOrder(res, orderId) {
    const order = await db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!order) throw new HttpError(404, 'That order doesn’t exist.');
    res.json({ order: (await withDetails([order]))[0] });
  }

  admin.patch('/orders/:id', async (req, res) => {
    if (!isStatus(req.body.status)) throw new HttpError(400, 'Unknown order status.');
    await db.run('UPDATE orders SET status = ? WHERE id = ?', [req.body.status, id(req.params.id)]);
    await sendOrder(res, id(req.params.id));
  });

  admin.post('/orders/:id/email', async (req, res) => {
    const orderId = id(req.params.id);
    const { kind } = req.body;
    if (!['order', 'copy'].includes(kind)) throw new HttpError(400, 'Choose which email to send.');
    if (kind === 'copy') {
      // Use the retailer's address as it is now, in case it was missing or wrong before.
      const retailer = await db.get(
        'SELECT r.id, r.email FROM orders o LEFT JOIN retailers r ON r.id = o.retailer_id WHERE o.id = ?', [orderId]);
      if (!retailer) throw new HttpError(404, 'That order doesn’t exist.');
      if (!retailer.id) throw new HttpError(400, 'This retailer has been deleted, so there’s no address to send to.');
      if (!retailer.email) throw new HttpError(400, 'This retailer has no email address. Add one on the Retailers page first.');
      await db.run(
        `INSERT INTO order_emails (order_id, kind, recipient, next_at) VALUES (?, 'copy', ?, ?)
         ON CONFLICT (order_id, kind) DO UPDATE SET recipient = excluded.recipient`,
        [orderId, retailer.email, new Date().toISOString()]);
    }
    await mailer.resend(orderId, kind);
    await sendOrder(res, orderId);
  });

  // -- Emails --

  admin.get('/emails', async (req, res) => {
    const before = req.query.before ? id(req.query.before) : Number.MAX_SAFE_INTEGER;
    const rows = await db.all(
      `SELECT e.id AS email_id, e.kind, e.recipient, e.status AS email_status, e.error, e.message, o.*
       FROM order_emails e JOIN orders o ON o.id = e.order_id
       WHERE e.id < ? ORDER BY e.id DESC LIMIT ${PAGE + 1}`, [before]);
    res.json({
      more: rows.length > PAGE,
      emails: rows.slice(0, PAGE).map(({ email_id, kind, recipient, email_status, error, message, ...order }) => {
        const { from, to, replyTo = [], subject } = mailer.show({ kind, recipient, message }, order, []);
        return { id: email_id, kind, from, to, replyTo, subject, status: email_status, error, created_at: order.created_at };
      }),
    });
  });

  // The message itself, shown in a locked-down frame because emails need inline styles.
  admin.get('/emails/:id/message', async (req, res) => {
    const email = await db.get('SELECT * FROM order_emails WHERE id = ?', [id(req.params.id)]);
    if (!email) throw new HttpError(404, 'That email doesn’t exist.');
    const order = await db.get('SELECT * FROM orders WHERE id = ?', [email.order_id]);
    const items = await db.all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', [email.order_id]);
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
    res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Email</title>${mailer.show(email, order, items).html}`);
  });

  // -- Daily totals --

  // Everything ordered on one day, added up per product.
  admin.get('/totals', async (req, res) => {
    const date = req.query.date ? readDate(req.query.date) : localDate(new Date());
    const rows = await db.all(
      `SELECT o.id AS order_id, o.retailer_id, o.retailer_name, i.product_id, i.sku, i.name, i.unit, i.qty,
              COALESCE(p.category, '') AS product_category
       FROM orders o JOIN order_items i ON i.order_id = o.id LEFT JOIN products p ON p.id = i.product_id
       WHERE o.order_date = ? AND o.status != 'cancelled'
       ORDER BY product_category = '', product_category COLLATE NOCASE, i.name COLLATE NOCASE, o.id`, [date]);

    const products = new Map();
    for (const row of rows) {
      // Quantities in different units, such as pcs and box, can't be added together.
      const key = `${row.product_id} ${row.unit}`;
      if (!products.has(key)) {
        products.set(key, { sku: row.sku, name: row.name, unit: row.unit, category: row.product_category, qty: 0, by: new Map() });
      }
      const product = products.get(key);
      const buyer = product.by.get(row.retailer_id) ?? { name: row.retailer_name, qty: 0 };
      buyer.qty += row.qty;
      product.qty += row.qty;
      product.by.set(row.retailer_id, buyer);
    }
    res.json({
      date,
      orders: new Set(rows.map((row) => row.order_id)).size,
      retailers: new Set(rows.map((row) => row.retailer_id)).size,
      products: [...products.values()].map(({ by, ...product }) => ({ ...product, retailers: [...by.values()] })),
    });
  });

  // -- Products --

  const readProduct = (body) => ({
    sku: text(body.sku, 'SKU code', { max: 40, required: true }),
    name: text(body.name, 'Product name', { required: true }),
    category: text(body.category, 'Category', { max: 60 }),
    unit: text(body.unit, 'Unit', { max: 30 }),
  });

  admin.get('/products', async (req, res) => {
    res.json({ products: await db.all(
      `SELECT * FROM products ORDER BY active DESC, category = '', category COLLATE NOCASE, name COLLATE NOCASE`) });
  });

  admin.get('/products.csv', async (req, res) => {
    const products = await db.all(`SELECT * FROM products ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE`);
    sendCsv(res, 'products.csv', [
      ['SKU', 'New SKU', 'Name', 'Category', 'Unit', 'Active'],
      ...products.map((p) => [p.sku, '', p.name, p.category, p.unit, p.active ? 'Yes' : 'No']),
    ]);
  });

  admin.post('/products', async (req, res) => {
    const p = readProduct(req.body);
    await savingUnique(`SKU code ${p.sku} is already used by another product.`, () =>
      db.run('INSERT INTO products (sku, name, category, unit) VALUES (?, ?, ?, ?)', [p.sku, p.name, p.category, p.unit]));
    res.status(201).json({ ok: true });
  });

  admin.put('/products/:id', async (req, res) => {
    const p = readProduct(req.body);
    const result = await savingUnique(`SKU code ${p.sku} is already used by another product.`, () =>
      db.run('UPDATE products SET sku = ?, name = ?, category = ?, unit = ? WHERE id = ?',
        [p.sku, p.name, p.category, p.unit, id(req.params.id)]));
    if (!result.rowsAffected) throw new HttpError(404, 'That product doesn’t exist.');
    res.json({ ok: true });
  });

  // Switches products on or off, or deletes them. Orders keep their own copy of what was ordered.
  admin.post('/products/bulk', async (req, res) => {
    const { action, ids } = req.body;
    const change = {
      activate: 'UPDATE products SET active = 1 WHERE id = ?',
      deactivate: 'UPDATE products SET active = 0 WHERE id = ?',
      delete: 'DELETE FROM products WHERE id = ?',
    };
    if (!Object.hasOwn(change, action)) throw new HttpError(400, 'Choose what to do with these products.');
    if (!Array.isArray(ids) || !ids.length || ids.length > 5000) throw new HttpError(400, 'Choose at least one product.');
    const results = await db.batch(ids.map((value) => ({ sql: change[action], args: [id(value)] })));
    res.json({ count: results.reduce((sum, result) => sum + result.rowsAffected, 0) });
  });

  // Adds new SKUs and updates existing ones. Nothing is saved if any row has a problem.
  admin.post('/products/import', async (req, res) => {
    const bySku = new Map((await db.all('SELECT id, sku FROM products')).map((p) => [p.sku.toLowerCase(), p]));
    const matched = new Set();
    const { list, has } = readTable({
      table: req.body.table,
      headings: {
        sku: ['sku', 'sku code', 'code', 'item code'],
        newSku: ['new sku', 'new sku code', 'new code'],
        name: ['name', 'product', 'product name', 'item'],
        category: ['category', 'group'],
        unit: ['unit', 'uom', 'pack'],
        active: ['active', 'ordering'],
      },
      required: ['sku', 'name'],
      read(cells) {
        const p = readProduct(cells);
        const newSku = text(cells.newSku, 'New SKU', { max: 40 });
        // Also look for the new code, so importing the same list twice is harmless.
        const current = bySku.get(p.sku.toLowerCase()) ?? bySku.get(newSku.toLowerCase());
        if (current && matched.has(current.id)) throw new HttpError(400, `${current.sku} appears twice in this list.`);
        if (current) matched.add(current.id);
        return { ...p, sku: newSku || p.sku, active: readYesNo(cells.active), current };
      },
      key: 'sku',
    });
    if (list.length > 5000) throw new HttpError(400, 'Import at most 5,000 products at a time.');
    for (const { sku, current } of list) {
      const owner = bySku.get(sku.toLowerCase());
      if (owner && owner !== current && !matched.has(owner.id)) {
        throw new HttpError(409, `SKU code ${sku} is already used by another product.`);
      }
    }

    const columns = ['sku', 'name', 'category', 'unit'].filter(has);
    await savingUnique('Your products changed while importing. Import the list again.', () => db.batch([
      // Free the codes being changed first, so two products can swap codes.
      ...list.filter((p) => p.current && p.current.sku !== p.sku).map((p) => ({
        sql: 'UPDATE products SET sku = ? WHERE id = ?', args: [`changing-${p.current.id}-${randomUUID()}`, p.current.id],
      })),
      ...list.map((p) => (p.current
        ? {
          sql: `UPDATE products SET ${columns.map((name) => `${name} = ?`).join(', ')}, active = COALESCE(?, active) WHERE id = ?`,
          args: [...columns.map((name) => p[name]), p.active, p.current.id],
        }
        : {
          sql: 'INSERT INTO products (sku, name, category, unit, active) VALUES (?, ?, ?, ?, ?)',
          args: [p.sku, p.name, p.category, p.unit, p.active ?? 1],
        })),
    ]));
    res.json({ count: list.length });
  });

  // -- Retailers --

  const readRetailer = (body) => {
    const username = text(body.username, 'Username', { max: 80, required: true });
    if (!/^[a-z0-9][a-z0-9._@+-]*$/i.test(username)) {
      throw new HttpError(400, 'Username can use letters, numbers and . _ - @ +, with no spaces.');
    }
    const email = text(body.email, 'Email', { max: 200 });
    if (email) emailAddress(email);
    return {
      username,
      email,
      name: text(body.name, 'Retailer name', { required: true }),
      phone: text(body.phone, 'Phone', { max: 40 }),
      address: text(body.address, 'Address', { max: 300, multiline: true }),
    };
  };
  const readPassword = (value) => {
    const password = text(value, 'Password', { max: 80, required: true });
    if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');
    return password;
  };
  const insertRetailer = (r, passwordHash) => ({
    sql: 'INSERT INTO retailers (name, username, password_hash, email, phone, address, active) VALUES (?, ?, ?, ?, ?, ?, ?)',
    args: [r.name, r.username, passwordHash, r.email, r.phone, r.address, r.active ?? 1],
  });
  const signOutEverywhere = (retailerId) => ({ sql: 'DELETE FROM sessions WHERE retailer_id = ?', args: [retailerId] });

  admin.get('/retailers', async (req, res) => {
    res.json({ retailers: await db.all(
      'SELECT id, name, username, email, phone, address, active FROM retailers ORDER BY active DESC, name COLLATE NOCASE') });
  });

  // Passwords are stored scrambled, so they can't be part of the list.
  admin.get('/retailers.csv', async (req, res) => {
    const retailers = await db.all('SELECT * FROM retailers ORDER BY name COLLATE NOCASE');
    sendCsv(res, 'retailers.csv', [
      ['Name', 'Username', 'Email', 'Phone', 'Address', 'Active'],
      ...retailers.map((r) => [r.name, r.username, r.email, r.phone, r.address, r.active ? 'Yes' : 'No']),
    ]);
  });

  admin.post('/retailers', async (req, res) => {
    const r = readRetailer(req.body);
    const passwordHash = await hashPassword(readPassword(req.body.password));
    await savingUnique(`Username ${r.username} is already used by another retailer.`, () =>
      db.batch([insertRetailer(r, passwordHash)]));
    res.status(201).json({ ok: true });
  });

  admin.put('/retailers/:id', async (req, res) => {
    const retailerId = id(req.params.id);
    const r = readRetailer(req.body);
    const active = req.body.active !== false;
    const passwordHash = req.body.password ? await hashPassword(readPassword(req.body.password)) : null;
    const [result] = await savingUnique(`Username ${r.username} is already used by another retailer.`, () => db.batch([
      {
        sql: `UPDATE retailers SET name = ?, username = ?, email = ?, phone = ?, address = ?, active = ?,
              password_hash = COALESCE(?, password_hash) WHERE id = ?`,
        args: [r.name, r.username, r.email, r.phone, r.address, active ? 1 : 0, passwordHash, retailerId],
      },
      // A new password, or blocking the retailer, signs out every phone and computer they use.
      ...(passwordHash || !active ? [signOutEverywhere(retailerId)] : []),
    ]));
    if (!result.rowsAffected) throw new HttpError(404, 'That retailer doesn’t exist.');
    res.json({ ok: true });
  });

  // Their orders stay, because each order keeps its own copy of the retailer's details.
  admin.delete('/retailers/:id', async (req, res) => {
    const retailerId = id(req.params.id);
    const [, result] = await db.batch([
      signOutEverywhere(retailerId), { sql: 'DELETE FROM retailers WHERE id = ?', args: [retailerId] },
    ]);
    if (!result.rowsAffected) throw new HttpError(404, 'That retailer doesn’t exist.');
    res.json({ ok: true });
  });

  // Adds new usernames and updates existing ones. Nothing is saved if any row has a problem.
  admin.post('/retailers/import', async (req, res) => {
    const { list, has } = readTable({
      table: req.body.table,
      headings: {
        name: ['name', 'retailer', 'retailer name', 'shop', 'shop name'],
        username: ['username', 'user name', 'user', 'user id', 'login'],
        password: ['password'],
        email: ['email', 'email address', 'e-mail'],
        phone: ['phone', 'phone number', 'mobile', 'mobile number'],
        address: ['address'],
        active: ['active', 'access'],
      },
      required: ['name', 'username'],
      read: (cells) => ({ ...readRetailer(cells), password: cells.password && readPassword(cells.password), active: readYesNo(cells.active) }),
      key: 'username',
    });
    // Scrambling passwords is slow on purpose, so a longer list could time out on a small server.
    if (list.length > 200) throw new HttpError(400, 'Import at most 200 retailers at a time.');

    const current = new Map((await db.all('SELECT id, username FROM retailers')).map((r) => [r.username.toLowerCase(), r.id]));
    const columns = ['name', 'email', 'phone', 'address'].filter(has);
    const credentials = [];
    const statements = await Promise.all(list.map(async (r) => {
      const existingId = current.get(r.username.toLowerCase());
      const password = r.password || (existingId ? '' : randomPassword());
      const passwordHash = password ? await hashPassword(password) : null;
      if (password) credentials.push({ name: r.name, username: r.username, password });
      if (!existingId) return [insertRetailer(r, passwordHash)];
      return [
        {
          sql: `UPDATE retailers SET ${columns.map((name) => `${name} = ?`).join(', ')},
                password_hash = COALESCE(?, password_hash), active = COALESCE(?, active) WHERE id = ?`,
          args: [...columns.map((name) => r[name]), passwordHash, r.active, existingId],
        },
        ...(passwordHash || r.active === 0 ? [signOutEverywhere(existingId)] : []),
      ];
    }));
    await savingUnique('One of these usernames was added while importing. Import the list again.', () => db.batch(statements.flat()));
    credentials.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ count: list.length, credentials });
  });

  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use('/api', api);

  // ---- Pages ----

  app.use('/fonts', express.static(`${PUBLIC}fonts`, { maxAge: '30d', immutable: true }));
  app.use(express.static(PUBLIC, { extensions: ['html'] }));
  app.use((req, res) => res.status(404).type('text').send('Page not found'));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message, ...error.extra });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'That’s too much data to send at once.' });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request wasn’t valid.' });
    log.error(error);
    res.status(500).json({ error: 'Something went wrong on the server. Try again in a minute.' });
  });

  return app;
}
