import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { randomPassword } from '../public/js/password.js';
import { ERRORS } from '../public/js/errors.js';
import { createAuth, failureLimiter, hashPassword } from './auth.js';
import { createCodes, phoneDigits } from './codes.js';
import { parseTable, toCsv } from './csv.js';
import { isUniqueError } from './db.js';
import { addDays, clock, isDate, isDeliveryDay, nextDelivery, sayDate, sayTime, shopDelivery } from './delivery.js';
import { emailAddress, HttpError, id, price, text } from './http.js';
import { offlineWorker } from './offline.js';
import { errorPage } from './page.js';
import { createProblems } from './problems.js';
import { claimForSap, isSplit, sapFile, sapOrders } from './sap.js';
import { timeOfDay } from './settings.js';
import { createUploads, SOURCES } from './uploads.js';
import { chainTemplate, storeTemplate } from './templates.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const PAGE = 100;
const FURTHEST = 60; // How many days ahead the team can choose a delivery day.

/**
 * What each kind of team login can do in the admin area. The main admin can do everything, and
 * anything not listed here is only for them, such as settings, deleting, and the team itself.
 */
const EVERYONE = ['sales', 'warehouse'];
const SALES = ['sales'];
const ALLOWED = [
  ['GET', /^\/(me|orders|orders\.csv|totals|retailers|sap)$/, EVERYONE],
  ['POST', /^\/sap$/, EVERYONE],
  ['PATCH', /^\/orders\/\d+$/, EVERYONE],
  ['POST', /^\/orders\/\d+\/email$/, SALES],
  ['POST', /^\/order-for$/, SALES],
  ['GET', /^\/(products|products\.csv|retailers\.csv)$/, SALES],
  ['POST', /^\/(products|retailers)(\/import)?$/, SALES],
  ['POST', /^\/products\/bulk$/, SALES],
  ['PUT', /^\/(products|retailers)\/\d+$/, SALES],
  ['GET', /^\/(uploads|uploads\/template|so\.csv)$/, SALES],
  ['POST', /^\/(uploads|uploads\/[0-9a-f-]+\/cancel|so\/import)$/, SALES],
  ['PATCH', /^\/retailers\/\d+$/, SALES],
];
const isAllowed = ({ role }, method, path) => role === 'admin'
  || ALLOWED.some(([verb, address, roles]) => verb === method && address.test(path) && roles.includes(role));

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** `now` gives the time, so tests can choose it. */
export function createApp({ db, mailer, settings, makeSms, log = console, now: timeNow = () => new Date() }) {
  const app = express();
  const codes = createCodes({ db, settings, mailer, makeSms, log });
  const auth = createAuth({ db, settings, codes, log });
  const problems = createProblems({ db, log });
  const uploads = createUploads({ db, settings });
  const marks = (list) => list.map(() => '?').join(', ');

  const localDate = (date) => clock(settings.values.timeZone, date).day;
  const isStatus = (key) => settings.values.statuses.some((status) => status.key === key);
  const statusLabel = (key) => settings.values.statuses.find((status) => status.key === key)?.label ?? key;
  const readDate = (value) => {
    if (!isDate(value)) {
      throw new HttpError('FORM-08', 'Dates must look like 2026-01-31.');
    }
    return value;
  };

  app.disable('x-powered-by');
  // Render puts the visitor's own address first in the list its proxies send. Counting back from the
  // end would give one of those proxies, and every shop would share one limit on wrong attempts.
  app.set('trust proxy', true);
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
      throw new HttpError('SYS-06', 'This request came from another website.');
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
      db.all(`SELECT order_id, product_id, sku, sap_sku, name, brand, category, pack_size, mrp, unit, qty, sap_to FROM order_items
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

  const forRetailer = ({ id, number, status, note, order_date, delivery_date, placed_by, created_at, items }) =>
    ({ id, number, status, note, order_date, delivery_date, placed_by, created_at, items: items.map(({ sap_to, ...item }) => item) });

  // ---- Retailers placing orders ----

  api.get('/config', (req, res) => {
    const { businessName, signInMessage, statuses, maxQuantity, helpPhone, helpEmail } = settings.values;
    res.json({ businessName, signInMessage, statuses, maxQuantity, signIn: codes.ways(), help: { phone: helpPhone, email: helpEmail } });
  });

  // A page that crashed in someone's browser tells the admin about it here. Each visitor can only send a few.
  const reports = failureLimiter({ max: 20, windowMs: 15 * 60 * 1000 });
  api.post('/problems', (req, res) => {
    const { code, place, detail } = req.body;
    reports.check(req.ip);
    reports.fail(req.ip);
    if (!Object.hasOwn(ERRORS, code) || !code.startsWith('APP-')) throw new HttpError('FORM-07', 'Reload the page and try again.');
    const browser = (req.get('user-agent') ?? '').slice(0, 200);
    res.status(201).json({ ref: problems.record({ code, place, detail: `${String(detail ?? '').slice(0, 1200)}\n${browser}` }) });
  });

  /** Who has signed in, or the shops to choose from when one owner has several. */
  const signedIn = ({ retailer, shops }) => (retailer
    ? { retailer: aboutRetailer(retailer) }
    : { shops: shops.map(({ id, name, address, customer_code }) => ({ id, name, address, customer_code })) });
  // `placed_by` is the team member ordering for this shop, or empty when the shop itself has signed in.
  const aboutRetailer = ({ id, name, username, customer_code, placed_by = '' }) => ({ id, name, username, customer_code, placed_by });
  const readChoice = (value) => (value === undefined ? undefined : id(value));

  api.post('/login/code', async (req, res) => res.json(await codes.request(req.body.contact)));

  api.post('/login/code/check', async (req, res) => {
    res.json(signedIn(await auth.signInWithCode(req, res, {
      id: text(req.body.id, 'Code', { max: 100, required: true }),
      code: text(req.body.code, 'Code', { max: 20, required: true }).replace(/\D/g, ''),
      chosenId: readChoice(req.body.shop),
    })));
  });

  api.post('/login', async (req, res) => {
    res.json(signedIn(await auth.signInRetailer(req, res, {
      login: text(req.body.username, 'Username', { max: 200, required: true }),
      password: text(req.body.password, 'Password', { max: 80, required: true }),
      chosenId: readChoice(req.body.shop),
    })));
  });
  api.post('/logout', auth.signOut('retailer'));

  api.get('/me', auth.requireRetailer, (req, res) => res.json({ retailer: aboutRetailer(req.retailer) }));

  /** When an order placed now is delivered. The team can choose the day, and isn't held to the cut-off. */
  function deliveryFor(retailer) {
    if (!retailer.placed_by) return shopDelivery(settings.values, retailer.cutoff, timeNow());
    const today = localDate(timeNow());
    const date = nextDelivery(today, settings.values);
    return { date, from: date, to: addDays(today, FURTHEST), days: settings.values.deliveryDays };
  }

  /** Checks the delivery day the page showed, so nobody is surprised by a later one. */
  function chosenDelivery(retailer, asked) {
    const delivery = deliveryFor(retailer);
    if (retailer.placed_by) {
      if (asked === undefined) return delivery.date;
      if (!isDate(asked) || asked < delivery.from || asked > delivery.to || !isDeliveryDay(asked, settings.values)) {
        throw new HttpError('ORD-13', `Choose a delivery day from ${sayDate(delivery.from)}, up to ${FURTHEST} days ahead.`, { delivery });
      }
      return asked;
    }
    if (delivery.closed) throw new HttpError('ORD-12', `Ordering closed at ${sayTime(delivery.cutoff)} today. Your slip is saved. Place it tomorrow, or ask our sales team to place it for you.`, { delivery });
    if (asked !== undefined && asked !== delivery.date) {
      throw new HttpError('ORD-11', `${delivery.late ? `It’s past ${sayTime(delivery.cutoff)}, so this` : 'This'} order would now be delivered on ${sayDate(delivery.date)}. If that’s fine, press Place order once more.`, { delivery });
    }
    return delivery.date;
  }

  // Says who's signed in too, because an owner may have switched shops in another tab.
  api.get('/products', auth.requireRetailer, async (req, res) => {
    res.json({ retailer: aboutRetailer(req.retailer), delivery: deliveryFor(req.retailer), products: await db.all(
      `SELECT id, sku, sap_sku, name, brand, category, pack_size, mrp, unit FROM products WHERE active = 1
       ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE`) });
  });

  api.get('/orders', auth.requireRetailer, async (req, res) => {
    const orders = await db.all('SELECT * FROM orders WHERE retailer_id = ? ORDER BY id DESC LIMIT 50', [req.retailer.id]);
    res.json({ orders: (await withDetails(orders)).map(forRetailer) });
  });

  api.post('/orders', auth.requireRetailer, async (req, res) => {
    const { retailer } = req;
    const { requestId, items, shop, earlier } = req.body;
    const isRequestId = (value) => typeof value === 'string' && UUID.test(value);
    if (!isRequestId(requestId)) throw new HttpError('ORD-05', 'Reload the page and try again.');
    if (shop !== undefined && shop !== retailer.id) {
      throw new HttpError('ORD-06', `${retailer.name} has signed in on this browser since. Reload the page to order for them, or sign in again for your own shop.`);
    }
    const note = text(req.body.note, 'Note', { max: 500, multiline: true });
    if (!Array.isArray(items) || !items.length) throw new HttpError('ORD-01', 'Add a quantity to at least one product.');
    if (items.length > 1000) throw new HttpError('ORD-02', 'An order can have at most 1,000 products.');

    const { maxQuantity, orderNumberFrom } = settings.values;
    const quantities = new Map();
    for (const item of items) {
      const { productId, qty } = item ?? {};
      if (!Number.isSafeInteger(productId) || quantities.has(productId)) throw new HttpError('ORD-05', 'Reload the page and try again.');
      if (!Number.isInteger(qty) || qty < 1 || qty > maxQuantity) {
        throw new HttpError('ORD-03', `Quantities must be whole numbers from 1 to ${maxQuantity}.`);
      }
      quantities.set(productId, qty);
    }

    // The same request sent twice (double tap, weak signal) returns the first order.
    const findExisting = (request = requestId) =>
      db.get('SELECT * FROM orders WHERE request_id = ? AND retailer_id = ?', [request, retailer.id]);
    const reply = async (order, status) => res.status(status).json({
      order: forRetailer((await withDetails([order]))[0]),
      copyTo: mailer.kind === 'preview' ? '' : order.retailer_email,
    });

    const existing = await findExisting();
    if (existing) return reply(existing, 200);

    // The answer to an earlier try was lost, and the slip has been changed since. If that try did
    // arrive, this would be a second order, so the retailer decides.
    const before = isRequestId(earlier) && (await findExisting(earlier));
    if (before) {
      throw new HttpError('ORD-07', `Your earlier try did go through, as order ${before.number}. You can see it in Past orders. To place this slip as a second order, press Place order once more.`,
        { placed: before.number });
    }

    const deliveryDate = chosenDelivery(retailer, req.body.delivery);
    const ids = [...quantities.keys()];
    const products = await db.all(
      `SELECT id, sku, sap_sku, name, brand, category, pack_size, mrp, unit FROM products WHERE active = 1 AND id IN (${marks(ids)})
       ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE`, ids);
    if (products.length !== ids.length) {
      const found = new Set(products.map((p) => p.id));
      throw new HttpError('ORD-04', 'Some products are no longer available. They’ve been taken off your slip. Check it and place the order again.',
        { unavailable: ids.filter((productId) => !found.has(productId)) });
    }

    const now = timeNow();
    const emails = [['order', ''], ...(retailer.email ? [['copy', retailer.email]] : [])];
    try {
      await db.batch([
        {
          sql: `INSERT INTO orders (number, request_id, retailer_id, retailer_name, retailer_email, retailer_phone, retailer_address,
                                    customer_code, sold_to, plant, nilgiris_plant, so_name, note, order_date, delivery_date, placed_by, created_at)
                VALUES ((SELECT MAX(?, COALESCE(MAX(number), 0) + 1) FROM orders), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [orderNumberFrom, requestId, retailer.id, retailer.name, retailer.email, retailer.phone, retailer.address,
            retailer.customer_code, retailer.sold_to, retailer.plant, retailer.nilgiris_plant, retailer.so_name, note, localDate(now), deliveryDate, retailer.placed_by, now.toISOString()],
        },
        ...products.map((product) => ({
          sql: `INSERT INTO order_items (order_id, product_id, sku, sap_sku, name, brand, category, pack_size, mrp, unit, qty)
                SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM orders WHERE request_id = ?`,
          args: [product.id, product.sku, product.sap_sku, product.name, product.brand, product.category, product.pack_size, product.mrp, product.unit,
            quantities.get(product.id), requestId],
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
    if (typeof password !== 'string' || !password) throw new HttpError('FORM-01', 'Password is required.');
    // The main admin has no username. Everyone else on the team has one.
    const username = text(req.body.username, 'Username', { max: 80 });
    if (username) await auth.signInStaff(req, res, { username, password: text(password, 'Password', { max: 200 }) });
    else await auth.signInAdmin(req, res, password);
    res.json({ ok: true });
  });
  api.post('/admin/logout', auth.signOut('admin'));

  const admin = express.Router();
  admin.use(auth.requireAdmin);
  admin.use((req, res, next) => {
    if (!isAllowed(req.staff, req.method, req.path)) throw new HttpError('SIGN-14', 'Your login isn’t allowed to do that. Ask the main admin.');
    next();
  });
  api.use('/admin', admin);

  /** `taken` makes the error to report when a code is already used, given the database's own message. */
  async function savingUnique(taken, save) {
    try {
      return await save();
    } catch (error) {
      throw isUniqueError(error) ? taken(error.message) : error;
    }
  }

  /**
   * Stops one person's changes from quietly replacing another's. `was` holds the details the form
   * was opened with, and `now` the ones saved at this moment.
   */
  function checkUnchanged(now, was, fields, code, message) {
    if (!was || typeof was !== 'object') return;
    if (fields.some((field) => was[field] !== undefined && (was[field] ?? '') !== (now[field] ?? ''))) throw new HttpError(code, message);
  }

  const lower = (value) => value.toLowerCase();
  /** Names are compared without capitals or extra spaces. */
  const sameName = (value) => lower(value).replace(/\s+/g, ' ').trim();
  const byField = (rows, field) => new Map(rows.filter((row) => row[field]).map((row) => [lower(row[field]), row]));

  /**
   * Reads a list pasted from a spreadsheet, finding each column by its heading. At least one of the
   * `required` columns must be there, and no two rows can share a value in the `unique` ones.
   * Missing columns and empty cells both reach `read` as empty text, which means "leave it as it is".
   */
  function readTable({ table, headings, required, unique, read }) {
    if (typeof table !== 'string' || !table.trim()) throw new HttpError('IMP-01', 'Paste your list first.');
    const [header, ...rows] = parseTable(table);
    const column = Object.fromEntries(Object.entries(headings).map(([name, aliases]) =>
      [name, header.findIndex((cell) => aliases.includes(lower(cell).replace(/[^a-z0-9]+/g, ' ').trim()))]));
    const has = (name) => column[name] >= 0;
    if (!required.some(has)) {
      throw new HttpError('IMP-02', `The first row must be headings, including ${required.map((name) => headings[name][0]).join(' or ')}.`);
    }
    const seen = new Set();
    const list = [];
    // Downloads put ' in front of text that Excel would run as a formula.
    const cellText = (cell = '') => {
      // Excel shows long codes and phone numbers this way, and copies them with digits missing.
      if (/^\d(\.\d+)?E\+\d+$/i.test(cell)) {
        throw new HttpError('IMP-03', `Excel has shortened a long number to ${cell}. Format that column as Text, enter the full number, and copy it again.`);
      }
      return cell.replace(/^'(?=[=+\-@])/, '');
    };
    rows.forEach((row, index) => {
      if (row.every((cell) => !cell)) return;
      try {
        const item = read(Object.fromEntries(Object.keys(headings).map((name) => [name, cellText(row[column[name]])])));
        for (const name of unique.filter((field) => item[field])) {
          const value = `${name} ${lower(item[name])}`;
          if (seen.has(value)) throw new HttpError('IMP-04', `${item[name]} appears twice in this list.`);
          seen.add(value);
        }
        list.push(item);
      } catch (error) {
        if (error instanceof HttpError) error.message = `Row ${index + 2}: ${error.message}`;
        throw error;
      }
    });
    if (!list.length) throw new HttpError('IMP-05', 'There’s nothing below the heading row.');
    return list;
  }

  /** Reads a Yes or No cell. Empty means "leave it as it is". */
  function readYesNo(value) {
    const word = lower(value);
    if (!word) return null;
    if (['yes', 'y', 'true', '1', 'active'].includes(word)) return 1;
    if (['no', 'n', 'false', '0', 'inactive'].includes(word)) return 0;
    throw new HttpError('IMP-06', 'Active must be Yes or No.');
  }

  function sendCsv(res, name, rows) {
    res.type('text/csv').attachment(name).send(toCsv(rows));
  }
  function sendXlsx(res, name, file) {
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(name).send(file);
  }

  admin.get('/me', async (req, res) => {
    // Once an order is confirmed someone has seen it, so its failed email no longer needs a warning.
    const { failed } = await db.get(
      `SELECT COUNT(*) AS failed FROM order_emails e JOIN orders o ON o.id = e.order_id
       WHERE e.kind = 'order' AND e.status = 'failed' AND o.status = 'new'`);
    const today = localDate(timeNow());
    res.json({
      user: req.staff, emailMode: mailer.kind, failedEmails: failed, failedCodes: await codes.failures(), signIn: codes.ways(),
      today, nextDelivery: nextDelivery(today, settings.values), plants: settings.values.plants,
    });
  });

  // -- Settings --

  /** The settings, and every MC there is to choose from. */
  const settingsPage = async () => ({
    settings: await settings.view(),
    mcs: await db.all(`SELECT MIN(category) AS name, COUNT(*) AS products FROM products WHERE category != '' GROUP BY category COLLATE NOCASE ORDER BY name COLLATE NOCASE`),
  });
  admin.get('/settings', async (req, res) => res.json(await settingsPage()));

  admin.put('/settings', async (req, res) => {
    await settings.save(await settings.check(req.body));
    res.json(await settingsPage());
  });

  admin.post('/test-code', async (req, res) => {
    await codes.test(req.body.contact);
    res.json({ ok: true });
  });

  admin.post('/password', async (req, res) => {
    await auth.changeAdminPassword(req, res, req.body.current, req.body.next);
    res.json({ ok: true });
  });

  // -- The team --

  const ROLES = ['sales', 'warehouse'];
  const readPerson = (body) => {
    if (!ROLES.includes(body.role)) throw new HttpError('FORM-07', 'Choose what this person does.');
    return { name: text(body.name, 'Name', { max: 60, required: true }), username: readUsername(body.username), role: body.role };
  };
  const readTeamPassword = (value) => {
    const password = text(value, 'Password', { max: 200, required: true });
    if (password.length < 8) throw new HttpError('TEAM-03', 'Password must be at least 8 characters.');
    return password;
  };
  const personTaken = ({ username }) => () => new HttpError('TEAM-01', `Username ${username} is already used by someone else on the team.`);

  admin.get('/staff', async (req, res) => {
    res.json({ staff: await db.all('SELECT id, name, username, role, active FROM staff ORDER BY active DESC, name COLLATE NOCASE') });
  });

  admin.post('/staff', async (req, res) => {
    const person = readPerson(req.body);
    const passwordHash = await hashPassword(readTeamPassword(req.body.password));
    await savingUnique(personTaken(person), () => db.run('INSERT INTO staff (name, username, role, password_hash) VALUES (?, ?, ?, ?)',
      [person.name, person.username, person.role, passwordHash]));
    res.status(201).json({ ok: true });
  });

  admin.put('/staff/:id', async (req, res) => {
    const staffId = id(req.params.id);
    const person = readPerson(req.body);
    const active = req.body.active !== false;
    const passwordHash = req.body.password ? await hashPassword(readTeamPassword(req.body.password)) : null;
    const [saved] = await savingUnique(personTaken(person), () => db.batch([
      {
        sql: 'UPDATE staff SET name = ?, username = ?, role = ?, active = ?, password_hash = COALESCE(?, password_hash) WHERE id = ?',
        args: [person.name, person.username, person.role, active ? 1 : 0, passwordHash, staffId],
      },
      ...(passwordHash || !active ? [{ sql: 'DELETE FROM sessions WHERE staff_id = ?', args: [staffId] }] : []),
    ]));
    if (!saved.rowsAffected) throw new HttpError('TEAM-02', 'That team member doesn’t exist any more.');
    res.json({ ok: true });
  });

  // Opens the order page as a shop, for whoever is signed in here.
  admin.post('/order-for', async (req, res) => {
    const retailer = await db.get('SELECT id FROM retailers WHERE id = ? AND active = 1', [id(req.body.retailer)]);
    if (!retailer) throw new HttpError('SHOP-03', 'That retailer is blocked or doesn’t exist any more.');
    await auth.orderFor(req, res, retailer.id);
    res.json({ ok: true });
  });

  // -- SAP --

  const readSource = (value) => {
    if (!Object.hasOwn(SOURCES, value ?? '')) throw new HttpError('FORM-07', 'Choose what kind of orders these are.');
    return value;
  };
  const readUpload = (value) => {
    if (typeof value !== 'string' || !UUID.test(value)) throw new HttpError('UPL-09', 'That upload doesn’t exist.');
    return value;
  };
  /** Which orders: one delivery day's, or one upload's. `file` is BrandBridge's ('focused') or the Nilgiris one ('other'). */
  const sapChoice = (from) => ({
    ...(from.upload ? { upload: readUpload(from.upload) } : { date: readDate(from.date) }),
    source: from.source ? readSource(from.source) : '',
    plant: text(from.plant, 'Plant', { max: 10 }), again: [true, 'true'].includes(from.again), file: from.file === 'other' ? 'other' : 'focused',
  });

  // What each file would hold, and which orders SAP would refuse.
  admin.get('/sap', async (req, res) => {
    const about = async (file) => {
      const { ready, incomplete, already } = await sapOrders(db, settings.values, { ...sapChoice(req.query), file });
      return { orders: ready.length, lines: ready.reduce((sum, order) => sum + order.lines.length, 0), incomplete, already };
    };
    const [focused, other] = [await about('focused'), await about('other')];
    // There's only one file until focused MCs are chosen in Settings.
    res.json({ ...focused, ...(isSplit(settings.values) || other.orders || other.already ? { other } : {}) });
  });

  // Makes one file, and notes which lines are in it, so none is entered in SAP twice.
  admin.post('/sap', async (req, res) => {
    const choice = sapChoice(req.body);
    const { ready } = await sapOrders(db, settings.values, choice);
    // Two people downloading at the same moment each get different orders.
    const orders = await claimForSap(db, ready, choice);
    if (!orders.length) throw new HttpError('ORD-14', 'There are no new orders to put in the file.');
    sendXlsx(res, `sap-orders-${choice.file === 'other' ? 'nilgiris-' : ''}${choice.date ?? orders[0].day}.xlsx`, sapFile(orders, settings.values, choice.file));
  });

  // -- Uploading SFA, chain outlet and franchise orders --

  const TEMPLATES = { chain: ['chain-orders.xlsx', chainTemplate], store: ['store-order.xlsx', storeTemplate] };

  admin.get('/uploads', async (req, res) => res.json({ uploads: await uploads.recent() }));

  admin.get('/uploads/template', async (req, res) => {
    if (!Object.hasOwn(TEMPLATES, req.query.source ?? '')) throw new HttpError('FORM-07', 'Choose what kind of orders these are.');
    const [name, make] = TEMPLATES[req.query.source];
    const [stores, sos, products] = await Promise.all([
      db.all(`SELECT customer_code, name, so_name FROM retailers WHERE active = 1 AND type = 'chain' ORDER BY name COLLATE NOCASE`),
      db.all(`SELECT DISTINCT so_name FROM retailers WHERE so_name != '' ORDER BY so_name COLLATE NOCASE`),
      db.all(`SELECT sku, sap_sku, name, category, pack_size, mrp, unit FROM products WHERE active = 1 ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE`),
    ]);
    sendXlsx(res, name, make({ stores, sos: sos.map((row) => row.so_name), products, maxQuantity: settings.values.maxQuantity }));
  });

  // The file is sent as it is. Without `save` this only says what's in it, and nothing is kept.
  admin.post('/uploads', express.raw({ type: 'application/octet-stream', limit: '5mb' }), async (req, res) => {
    const { query } = req;
    const now = timeNow();
    const upload = {
      bytes: Buffer.isBuffer(req.body) ? req.body : null,
      source: readSource(query.source),
      today: localDate(now),
      form: {
        delivery: chosenDelivery({ placed_by: req.staff.name }, query.delivery || undefined),
        retailer: query.retailer ? id(query.retailer) : 0,
        reference: text(query.reference, 'PO number', { max: 35 }),
        expiry: query.expiry ? readDate(query.expiry) : '',
        so: text(query.so, 'SO name', { max: 60 }),
      },
    };
    if (query.save !== 'true') return res.json(await uploads.check(upload));
    res.status(201).json(await uploads.save({ ...upload, now, by: req.staff.name, name: text(query.name, 'File name', { max: 200 }), expect: Number(query.expect) }));
  });

  admin.post('/uploads/:id/cancel', async (req, res) => res.json(await uploads.cancel(readUpload(req.params.id))));

  // -- Orders --

  function orderFilter(query) {
    const where = ['1 = 1'];
    const args = [];
    if (query.from) { where.push('order_date >= ?'); args.push(readDate(query.from)); }
    if (query.to) { where.push('order_date <= ?'); args.push(readDate(query.to)); }
    if (query.delivery) { where.push('delivery_date = ?'); args.push(readDate(query.delivery)); }
    if (query.retailer) { where.push('retailer_id = ?'); args.push(id(query.retailer)); }
    if (query.source) { where.push('source = ?'); args.push(readSource(query.source)); }
    if (query.upload) { where.push('upload_id = ?'); args.push(readUpload(query.upload)); }
    if (query.status) {
      if (!isStatus(query.status)) throw new HttpError('ORD-09', 'That order step doesn’t exist any more. Reload the page.');
      where.push('status = ?');
      args.push(query.status);
    }
    if (query.email === 'failed') {
      where.push(`id IN (SELECT order_id FROM order_emails WHERE kind = 'order' AND status = 'failed')`);
    }
    return { where, args };
  }

  // An order placed before its store had an SO name shows the one added since.
  const ORDER = `orders.*, COALESCE(NULLIF(orders.so_name, ''), (SELECT so_name FROM retailers WHERE id = orders.retailer_id), '') AS so`;

  admin.get('/orders', async (req, res) => {
    const { where, args } = orderFilter(req.query);
    if (req.query.before) { where.push('id < ?'); args.push(id(req.query.before)); }
    const rows = await db.all(
      `SELECT ${ORDER} FROM orders WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${PAGE + 1}`, args);
    res.json({ orders: await withDetails(rows.slice(0, PAGE)), more: rows.length > PAGE });
  });

  admin.get('/orders.csv', async (req, res) => {
    const { where, args } = orderFilter(req.query);
    const rows = await db.all(
      // An order placed before its SAP codes were known shows the ones added since.
      `SELECT o.number, o.order_date, o.delivery_date, o.placed_by, COALESCE(NULLIF(o.plant, ''), r.plant, '') AS plant, o.retailer_name, o.status, o.note, i.sku, i.name, i.brand, i.pack_size, i.mrp, i.unit, i.qty,
              COALESCE(NULLIF(i.sap_sku, ''), p.sap_sku, '') AS sap_sku,
              COALESCE(NULLIF(o.customer_code, ''), r.customer_code, '') AS customer_code,
              o.source, o.reference, o.po_expiry, COALESCE(NULLIF(o.so_name, ''), r.so_name, '') AS so_name, COALESCE(NULLIF(i.category, ''), p.category, '') AS category
       FROM (SELECT * FROM orders WHERE ${where.join(' AND ')}) o JOIN order_items i ON i.order_id = o.id
       LEFT JOIN products p ON p.id = i.product_id LEFT JOIN retailers r ON r.id = o.retailer_id
       ORDER BY o.id, i.id`, args);
    sendCsv(res, 'orders.csv', [
      ['Order', 'Date', 'Customer code', 'Retailer', 'Status', 'SAP SKU ID', 'SKU', 'Product', 'Brand', 'Pack size', 'MRP', 'Quantity', 'Unit', 'Note', 'Delivery date', 'Plant', 'Placed by',
        'Order type', 'SO name', 'PO or SFA number', 'PO expiry date', 'MC'],
      ...rows.map((r) => [r.number, r.order_date, r.customer_code, r.retailer_name, statusLabel(r.status), r.sap_sku, r.sku, r.name,
        r.brand, r.pack_size, r.mrp ?? '', r.qty, r.unit, r.note, r.delivery_date, r.plant, r.placed_by,
        SOURCES[r.source]?.label ?? '', r.so_name, r.reference, r.po_expiry, r.category]),
    ]);
  });

  async function sendOrder(res, orderId) {
    const order = await db.get(`SELECT ${ORDER} FROM orders WHERE id = ?`, [orderId]);
    if (!order) throw new HttpError('ORD-08', 'That order doesn’t exist.');
    res.json({ order: (await withDetails([order]))[0] });
  }

  admin.patch('/orders/:id', async (req, res) => {
    const { status, was } = req.body;
    const orderId = id(req.params.id);
    if (!isStatus(status)) throw new HttpError('ORD-09', 'That order step doesn’t exist any more. Reload the page.');
    const { rowsAffected } = await db.run('UPDATE orders SET status = ? WHERE id = ? AND status = COALESCE(?, status)',
      [status, orderId, typeof was === 'string' ? was : null]);
    if (!rowsAffected) {
      const order = await db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
      if (order && order.status !== status) {
        throw new HttpError('ORD-10', `Someone else has just marked order ${order.number} ${lower(statusLabel(order.status))}. Change it again if you need to.`, { status: order.status });
      }
    }
    await sendOrder(res, orderId);
  });

  admin.post('/orders/:id/email', async (req, res) => {
    const orderId = id(req.params.id);
    const { kind } = req.body;
    if (!['order', 'copy'].includes(kind)) throw new HttpError('FORM-07', 'Choose which email to send.');
    if (kind === 'copy') {
      // Use the retailer's address as it is now, in case it was missing or wrong before.
      const retailer = await db.get(
        'SELECT r.id, r.email FROM orders o LEFT JOIN retailers r ON r.id = o.retailer_id WHERE o.id = ?', [orderId]);
      if (!retailer) throw new HttpError('ORD-08', 'That order doesn’t exist.');
      if (!retailer.id) throw new HttpError('MAIL-01', 'This retailer has been deleted, so there’s no address to send to.');
      if (!retailer.email) throw new HttpError('MAIL-02', 'This retailer has no email address. Add one on the Retailers page first.');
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
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
    const email = await db.get('SELECT * FROM order_emails WHERE id = ?', [id(req.params.id)]);
    if (!email) throw new HttpError('MAIL-03', 'That email doesn’t exist.');
    const order = await db.get('SELECT * FROM orders WHERE id = ?', [email.order_id]);
    const items = await db.all('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', [email.order_id]);
    res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Email</title>${mailer.show(email, order, items).html}`);
  });

  // -- Daily totals --

  // Everything ordered on one day, added up per product.
  admin.get('/totals', async (req, res) => {
    const date = req.query.date ? readDate(req.query.date) : localDate(timeNow());
    const day = req.query.by === 'delivery' ? 'delivery_date' : 'order_date';
    const rows = await db.all(
      `SELECT o.id AS order_id, o.retailer_id, o.retailer_name, i.product_id, i.sku, i.name, i.unit, i.qty,
              COALESCE(NULLIF(i.sap_sku, ''), p.sap_sku, '') AS sap_sku,
              COALESCE(p.category, '') AS product_category
       FROM orders o JOIN order_items i ON i.order_id = o.id LEFT JOIN products p ON p.id = i.product_id
       WHERE o.${day} = ? AND o.status != 'cancelled'
       ORDER BY product_category = '', product_category COLLATE NOCASE, i.name COLLATE NOCASE, o.id`, [date]);

    const products = new Map();
    for (const row of rows) {
      // Quantities in different units, such as pcs and box, can't be added together.
      const key = `${row.product_id} ${row.unit}`;
      if (!products.has(key)) {
        products.set(key, { sku: row.sku, sap_sku: row.sap_sku, name: row.name, unit: row.unit, category: row.product_category, qty: 0, by: new Map() });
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
    sap_sku: text(body.sap_sku, 'SAP SKU ID', { max: 40 }),
    name: text(body.name, 'Product name', { required: true }),
    brand: text(body.brand, 'Brand', { max: 60 }),
    category: text(body.category, 'Category', { max: 60 }),
    pack_size: text(body.pack_size, 'Pack size', { max: 40 }),
    mrp: price(body.mrp, 'MRP'),
    unit: text(body.unit, 'Unit', { max: 30 }),
  });
  /** A product without its own SKU code uses its SAP one. */
  const withSku = (body) => ({ ...body, sku: body.sku || body.sap_sku });
  const PRODUCT_FIELDS = ['sku', 'sap_sku', 'name', 'brand', 'category', 'pack_size', 'mrp', 'unit'];
  const productValues = (p) => PRODUCT_FIELDS.map((field) => p[field]);
  const INSERT_PRODUCT = `INSERT INTO products (${PRODUCT_FIELDS.join(', ')}, active) VALUES (${marks(PRODUCT_FIELDS)}, ?)`;
  const UPDATE_PRODUCT = `UPDATE products SET ${PRODUCT_FIELDS.map((field) => `${field} = ?`).join(', ')}, active = COALESCE(?, active) WHERE id = ?`;
  const productTaken = (p) => (problem) => (problem.includes('sap_sku')
    ? new HttpError('PROD-02', `SAP SKU ID ${p.sap_sku} is already used by another product.`)
    : new HttpError('PROD-01', `SKU code ${p.sku} is already used by another product.`));
  const findProduct = async (productId) => {
    const product = await db.get('SELECT * FROM products WHERE id = ?', [productId]);
    if (!product) throw new HttpError('PROD-03', 'That product doesn’t exist any more. Someone may have deleted it.');
    return product;
  };

  admin.get('/products', async (req, res) => {
    res.json({ products: await db.all(
      `SELECT * FROM products ORDER BY active DESC, category = '', category COLLATE NOCASE, name COLLATE NOCASE`) });
  });

  admin.get('/products.csv', async (req, res) => {
    const products = await db.all(`SELECT * FROM products ORDER BY category = '', category COLLATE NOCASE, name COLLATE NOCASE`);
    sendCsv(res, 'products.csv', [
      ['SKU', 'New SKU', 'SAP SKU ID', 'Name', 'Brand', 'Category', 'Pack size', 'MRP', 'Unit', 'Active'],
      ...products.map((p) => [p.sku, '', p.sap_sku, p.name, p.brand, p.category, p.pack_size, p.mrp ?? '', p.unit, p.active ? 'Yes' : 'No']),
    ]);
  });

  admin.post('/products', async (req, res) => {
    const p = readProduct(withSku(req.body));
    await savingUnique(productTaken(p), () => db.run(INSERT_PRODUCT, [...productValues(p), 1]));
    res.status(201).json({ ok: true });
  });

  admin.put('/products/:id', async (req, res) => {
    const productId = id(req.params.id);
    const p = readProduct(withSku(req.body));
    checkUnchanged(await findProduct(productId), req.body.was, PRODUCT_FIELDS, 'PROD-05',
      'Someone else changed this product while you had it open. Close this and open it again to see their changes.');
    await savingUnique(productTaken(p), () => db.run(UPDATE_PRODUCT, [...productValues(p), null, productId]));
    res.json({ ok: true });
  });

  // Switches products on or off, or deletes them. Orders keep their own copy of what was ordered.
  admin.post('/products/bulk', async (req, res) => {
    const { action, ids } = req.body;
    if (action === 'delete' && req.staff.role !== 'admin') throw new HttpError('SIGN-14', 'Only the main admin can delete products. Make them inactive instead.');
    const change = {
      activate: 'UPDATE products SET active = 1 WHERE id = ?',
      deactivate: 'UPDATE products SET active = 0 WHERE id = ?',
      delete: 'DELETE FROM products WHERE id = ?',
    };
    if (!Object.hasOwn(change, action)) throw new HttpError('FORM-07', 'Choose what to do with these products.');
    if (!Array.isArray(ids) || !ids.length || ids.length > 5000) throw new HttpError('PROD-04', 'Choose at least one product.');
    const results = await db.batch(ids.map((value) => ({ sql: change[action], args: [id(value)] })));
    res.json({ count: results.reduce((sum, result) => sum + result.rowsAffected, 0) });
  });

  /** Joins a sheet's "Pack Size" and "Pack UoM" cells the way they're printed on a pack: 0.15 and KG become 150 g. */
  function packSize(size, unit) {
    if (!size || !unit) return size;
    const [name, smaller] = { kg: ['kg', 'g'], l: ['L', 'ml'] }[lower(unit)] ?? [unit];
    const number = Number(size);
    return smaller && number > 0 && number < 1 ? `${Math.round(number * 100_000) / 100} ${smaller}` : `${size} ${name}`;
  }

  /**
   * Finds the row's product or retailer: by the portal's own code, or else by its SAP code, or
   * else by name. A name only counts while the one here has no SAP code, or the row gives none.
   * Products listed twice under one name take the SAP codes in turn. Shops never do, because two
   * branches can share a name.
   */
  function findByCodes({ rows, own, sap, matched, twins = false }) {
    const byOwn = byField(rows, own);
    const bySap = byField(rows, sap);
    const byName = Map.groupBy(rows, (row) => sameName(row.name));
    return {
      byOwn,
      bySap,
      find(ownCodes, sapCode, name) {
        const codes = ownCodes.filter(Boolean);
        let found = codes.map((code) => byOwn.get(lower(code))).find(Boolean);
        if (!codes.length) {
          found = bySap.get(lower(sapCode));
          if (!found) {
            const named = (byName.get(sameName(name)) ?? []).filter((row) => !sapCode || (!row[sap] && !matched.has(row.id)));
            if (named.length > 1 && !(twins && sapCode)) throw new HttpError('IMP-07', `${named.length} here are called ${name}. Add their codes to the list, so the right one is updated.`);
            [found] = named;
          }
        }
        if (found && matched.has(found.id)) throw new HttpError('IMP-04', `${found[own]} appears twice in this list.`);
        if (found) matched.add(found.id);
        return found;
      },
    };
  }

  // Adds new products and updates existing ones. Nothing is saved if any row has a problem.
  admin.post('/products/import', async (req, res) => {
    const matched = new Set();
    const { byOwn, bySap, find } = findByCodes({ rows: await db.all('SELECT * FROM products'), own: 'sku', sap: 'sap_sku', matched, twins: true });
    const list = readTable({
      table: req.body.table,
      headings: {
        name: ['name', 'product', 'product name', 'item', 'item name', 'description', 'material description', 'sku name', 'sku description'],
        sap_sku: ['sap sku id', 'sap sku', 'sap sku code', 'sap id', 'sap code', 'sap material', 'sap material code', 'article', 'article code', 'article number', 'article no', 'sap article', 'sap article code', 'material', 'material code', 'material number', 'material no'],
        sku: ['sku', 'sku code', 'sku id', 'code', 'item code'],
        newSku: ['new sku', 'new sku code', 'new code'],
        brand: ['brand', 'brand name'],
        category: ['category', 'mc', 'mc name', 'mc description', 'merchandise category', 'material category', 'material group', 'group'],
        pack_size: ['pack size', 'pack', 'size', 'packsize'],
        pack_unit: ['pack uom', 'pack unit', 'pack size uom'],
        mrp: ['mrp', 'mrp rs', 'mrp inr', 'mrp in rs'],
        unit: ['unit', 'uom', 'order unit'],
        active: ['active', 'ordering'],
      },
      required: ['name', 'sap_sku', 'sku'],
      unique: ['sku', 'sap_sku'],
      read(cells) {
        // Also look for the new code, so importing the same list twice is harmless.
        const current = find([cells.sku, cells.newSku], cells.sap_sku, cells.name);
        const given = Object.fromEntries(['sap_sku', 'name', 'brand', 'category', 'mrp', 'unit'].filter((name) => cells[name]).map((name) => [name, cells[name]]));
        if (cells.pack_size) given.pack_size = packSize(cells.pack_size, cells.pack_unit);
        const sku = cells.newSku || cells.sku || current?.sku || cells.sap_sku;
        if (!sku) throw new HttpError('IMP-08', `${cells.name || 'This product'} is new, so it needs a SAP SKU ID or an SKU code.`);
        return { ...readProduct({ ...current, ...given, sku }), active: readYesNo(cells.active), current };
      },
    });
    if (list.length > 5000) throw new HttpError('IMP-09', 'Import at most 5,000 products at a time.');
    for (const p of list) {
      for (const [codes, field] of [[byOwn, 'sku'], [bySap, 'sap_sku']]) {
        const owner = codes.get(lower(p[field]));
        if (owner && owner !== p.current && !matched.has(owner.id)) throw productTaken(p)(field);
      }
    }

    await savingUnique(() => new HttpError('IMP-10', 'Your products changed while importing. Import the list again.'), () => db.batch([
      // Free the codes being changed first, so two products can swap codes.
      ...list.filter(({ current, ...p }) => current && (current.sku !== p.sku || current.sap_sku !== p.sap_sku)).map(({ current }) => ({
        sql: `UPDATE products SET sku = ?, sap_sku = '' WHERE id = ?`, args: [`changing-${current.id}-${randomUUID()}`, current.id],
      })),
      ...list.map((p) => (p.current
        ? { sql: UPDATE_PRODUCT, args: [...productValues(p), p.active, p.current.id] }
        : { sql: INSERT_PRODUCT, args: [...productValues(p), p.active ?? 1] })),
    ]));
    res.json({ count: list.length, added: list.filter((p) => !p.current).length });
  });

  // -- Retailers --

  function readUsername(value) {
    const username = text(value, 'Username', { max: 80, required: true });
    if (!/^[a-z0-9][a-z0-9._@+-]*$/i.test(username)) {
      throw new HttpError('SHOP-04', 'Username can use letters, numbers and . _ - @ +, with no spaces.');
    }
    return username;
  }
  /** `current` keeps a plant that was fine when it was saved, even if it has left the list since. */
  function readPlant(value, current) {
    const plant = text(value, 'Plant code', { max: 10 });
    const { plants } = settings.values;
    if (plant && plant !== current && plants.length && !plants.some(({ code }) => code === plant)) {
      throw new HttpError('SHOP-08', `Plant ${plant} isn’t in the list. Use ${plants.map(({ code }) => code).join(', ')}, or add it under Settings, SAP file.`);
    }
    return plant;
  }
  /** Only franchise stores sign in. Chain outlets and SFA stores are here so that uploaded orders can find them. */
  const TYPES = { franchise: 'Franchise', chain: 'Chain', sfa: 'SFA' };
  function readType(value) {
    const type = lower(text(value, 'Store type', { max: 30 }) || 'franchise').replace(/ (store|outlet)s?$/, '');
    if (!Object.hasOwn(TYPES, type)) throw new HttpError('SHOP-10', 'Store type must be Franchise, Chain or SFA.');
    return type;
  }
  const readSo = (value) => text(value, 'SO name', { max: 60 }).replace(/\s+/g, ' ');
  const readRetailer = (body, current) => {
    const username = readUsername(body.username);
    const customerCode = text(body.customer_code, 'Ship-to party', { max: 40 });
    const soldTo = text(body.sold_to, 'Sold-to party', { max: 40 });
    const email = text(body.email, 'Email', { max: 200 });
    if (email) emailAddress(email);
    const phone = text(body.phone, 'Phone', { max: 40 });
    if (phone && !phoneDigits(phone, settings.values.countryCode)) {
      throw new HttpError('FORM-06', `“${phone}” isn’t a complete phone number. Enter one number, such as 98200 00000.`);
    }
    return {
      username,
      email,
      phone,
      name: text(body.name, 'Entity name', { required: true }),
      customer_code: customerCode,
      sold_to: soldTo === customerCode ? '' : soldTo,
      plant: readPlant(body.plant, current?.plant),
      cutoff: timeOfDay(body.cutoff, 'Cut-off time'),
      type: readType(body.type),
      so_name: readSo(body.so_name),
      sfa_code: text(body.sfa_code, 'SFA store code', { max: 40 }),
      nilgiris_plant: text(body.nilgiris_plant, 'Nilgiris plant code', { max: 10 }),
      address: text(body.address, 'Address', { max: 300, multiline: true }),
    };
  };
  const readPassword = (value) => {
    const password = text(value, 'Password', { max: 80, required: true });
    if (password.length < 6) throw new HttpError('SHOP-05', 'Password must be at least 6 characters.');
    return password;
  };
  const RETAILER_FIELDS = ['name', 'customer_code', 'sold_to', 'plant', 'cutoff', 'username', 'email', 'phone', 'address', 'type', 'so_name', 'sfa_code', 'nilgiris_plant'];
  const retailerValues = (r) => RETAILER_FIELDS.map((field) => r[field]);
  const insertRetailer = (r, passwordHash) => ({
    sql: `INSERT INTO retailers (${RETAILER_FIELDS.join(', ')}, password_hash, active) VALUES (${marks(RETAILER_FIELDS)}, ?, ?)`,
    args: [...retailerValues(r), passwordHash, r.active ?? 1],
  });
  const updateRetailer = (r, passwordHash, active, retailerId) => ({
    sql: `UPDATE retailers SET ${RETAILER_FIELDS.map((field) => `${field} = ?`).join(', ')},
          password_hash = COALESCE(?, password_hash), active = COALESCE(?, active) WHERE id = ?`,
    args: [...retailerValues(r), passwordHash, active, retailerId],
  });
  const signOutEverywhere = (retailerId) => ({ sql: 'DELETE FROM sessions WHERE retailer_id = ?', args: [retailerId] });
  const retailerTaken = (r) => (problem) => (problem.includes('customer_code')
    ? new HttpError('SHOP-02', `Customer code ${r.customer_code} is already used by another retailer.`)
    : problem.includes('sfa_code') ? new HttpError('SHOP-09', `SFA store code ${r.sfa_code} is already used by another retailer.`)
    : new HttpError('SHOP-01', `Username ${r.username} is already used by another retailer.`));

  /** A username for a retailer who wasn't given one: the customer code, or else the name. */
  function makeUsername({ customer_code: code = '', name = '' }, taken) {
    const start = lower(code || name).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'shop';
    let username = start;
    for (let number = 2; taken.has(username); number += 1) username = `${start}-${number}`;
    taken.add(username);
    return username;
  }
  /** Whether a one-time code can reach this retailer, so they can do without a password. */
  function canGetCodes({ email, phone, type }) {
    const ways = codes.ways();
    return type === 'franchise' && Boolean((ways.email && email) || (ways.sms && phone));
  }

  admin.get('/retailers', async (req, res) => {
    // The warehouse only needs the names, to filter orders by.
    if (req.staff.role === 'warehouse') return res.json({ retailers: await db.all('SELECT id, name, customer_code, active FROM retailers ORDER BY active DESC, name COLLATE NOCASE') });
    res.json({ signIn: codes.ways(), retailers: await db.all(
      `SELECT id, ${RETAILER_FIELDS.join(', ')}, active, password_hash != '' AS has_password
       FROM retailers ORDER BY active DESC, name COLLATE NOCASE`) });
  });

  // Passwords are stored scrambled, so they can't be part of the list.
  admin.get('/retailers.csv', async (req, res) => {
    const retailers = await db.all('SELECT * FROM retailers ORDER BY name COLLATE NOCASE');
    sendCsv(res, 'retailers.csv', [
      ['Name', 'Customer code', 'Username', 'Email', 'Phone', 'Address', 'Active', 'Sold-to party', 'Plant code', 'Cut-off time',
        'Store type', 'SO name', 'SFA store code', 'Nilgiris plant code'],
      ...retailers.map((r) => [r.name, r.customer_code, r.username, r.email, r.phone, r.address, r.active ? 'Yes' : 'No', r.sold_to, r.plant, r.cutoff,
        TYPES[r.type], r.so_name, r.sfa_code, r.nilgiris_plant]),
    ]);
  });

  admin.post('/retailers', async (req, res) => {
    const taken = new Set((await db.all('SELECT username FROM retailers')).map((r) => lower(r.username)));
    const r = readRetailer({ ...req.body, username: req.body.username || makeUsername(req.body, taken) });
    if (r.type === 'franchise' && !req.body.password && !canGetCodes(r)) {
      throw new HttpError('SHOP-06', 'Add a password. A sign-in code can’t be sent to this retailer yet.');
    }
    const passwordHash = req.body.password ? await hashPassword(readPassword(req.body.password)) : '';
    await savingUnique(retailerTaken(r), () => db.batch([insertRetailer(r, passwordHash)]));
    res.status(201).json({ username: r.username });
  });

  admin.put('/retailers/:id', async (req, res) => {
    const retailerId = id(req.params.id);
    const now = await db.get('SELECT * FROM retailers WHERE id = ?', [retailerId]);
    if (!now) throw new HttpError('SHOP-03', 'That retailer doesn’t exist any more. Someone may have deleted them.');
    // A page opened before a detail was added here doesn't send it, so it stays as it is.
    const r = readRetailer({ ...Object.fromEntries(['sold_to', 'plant', 'cutoff', 'type', 'so_name', 'sfa_code', 'nilgiris_plant'].map((field) => [field, now[field]])), ...req.body }, now);
    const active = req.body.active !== false;
    const passwordHash = req.body.password ? await hashPassword(readPassword(req.body.password)) : null;
    checkUnchanged(now, req.body.was, [...RETAILER_FIELDS, 'active'], 'SHOP-07',
      'Someone else changed this retailer while you had them open. Close this and open it again to see their changes.');
    await savingUnique(retailerTaken(r), () => db.batch([
      updateRetailer(r, passwordHash, active ? 1 : 0, retailerId),
      // A new password, or blocking the retailer, signs out every phone and computer they use.
      ...(passwordHash || !active || r.type !== now.type ? [signOutEverywhere(retailerId)] : []),
    ]));
    res.json({ username: r.username });
  });

  // -- Which sales officer (SO) looks after which store --

  // One store, straight from the list.
  admin.patch('/retailers/:id', async (req, res) => {
    const retailerId = id(req.params.id);
    const soName = readSo(req.body.so_name);
    const { rowsAffected } = await db.run('UPDATE retailers SET so_name = ? WHERE id = ? AND so_name = COALESCE(?, so_name)',
      [soName, retailerId, typeof req.body.was === 'string' ? req.body.was : null]);
    if (!rowsAffected) {
      const now = await db.get('SELECT so_name FROM retailers WHERE id = ?', [retailerId]);
      if (!now) throw new HttpError('SHOP-03', 'That retailer doesn’t exist any more. Someone may have deleted them.');
      if (now.so_name !== soName) throw new HttpError('SHOP-07', `Someone else has just changed this to ${now.so_name || 'no SO'}. Change it again if you need to.`, { so_name: now.so_name });
    }
    res.json({ so_name: soName });
  });

  admin.get('/so.csv', async (req, res) => {
    const retailers = await db.all('SELECT * FROM retailers ORDER BY name COLLATE NOCASE');
    sendCsv(res, 'store-and-so.csv', [
      ['Customer code', 'SFA store code', 'Store name', 'Store type', 'SO name'],
      ...retailers.map((r) => [r.customer_code, r.sfa_code, r.name, TYPES[r.type], r.so_name]),
    ]);
  });

  // Fills in the SO for stores that are already here. It never adds a store, so a mistyped code can't make one.
  admin.post('/so/import', async (req, res) => {
    const rows = await db.all('SELECT * FROM retailers');
    const byCode = byField(rows, 'customer_code');
    const bySfa = byField(rows, 'sfa_code');
    const byName = Map.groupBy(rows, (row) => sameName(row.name));
    const matched = new Set();
    const list = readTable({
      table: req.body.table,
      headings: {
        so_name: ['so name', 'so', 'sales officer', 'sales officer name', 'executive name'],
        customer_code: ['customer code', 'ship to party', 'ship to', 'store code', 'sap code', 'sap customer code', 'code'],
        sfa_code: ['sfa store code', 'sfa code'],
        name: ['store name', 'store', 'name', 'entity name', 'retailer', 'retailer name', 'outlet', 'outlet name', 'shop', 'shop name'],
      },
      required: ['so_name'],
      unique: [],
      read({ so_name: so, customer_code: code, sfa_code: sfa, name }) {
        const said = [code || sfa, name].filter(Boolean).join(', ') || 'This row';
        const named = byName.get(sameName(name)) ?? [];
        const store = byCode.get(lower(code)) ?? bySfa.get(lower(sfa)) ?? (code || sfa || named.length > 1 ? undefined : named[0]);
        if (!code && !sfa && named.length > 1) throw new HttpError('IMP-07', `${named.length} stores are called ${name}. Add their customer codes.`);
        if (!store) throw new HttpError('IMP-13', `${said} isn’t under Retailers. Correct it, or add the store first.`);
        if (matched.has(store.id)) throw new HttpError('IMP-04', `${store.name} appears twice in this list.`);
        matched.add(store.id);
        return { id: store.id, so_name: readSo(so) };
      },
    });
    const given = list.filter((row) => row.so_name); // An empty cell leaves the store's SO as it is.
    if (!given.length) throw new HttpError('IMP-05', 'No SO names are filled in.');
    await db.batch(given.map((row) => ({ sql: 'UPDATE retailers SET so_name = ? WHERE id = ?', args: [row.so_name, row.id] })));
    res.json({ count: given.length });
  });

  // Their orders stay, because each order keeps its own copy of the retailer's details.
  admin.delete('/retailers/:id', async (req, res) => {
    const retailerId = id(req.params.id);
    const [, result] = await db.batch([
      signOutEverywhere(retailerId), { sql: 'DELETE FROM retailers WHERE id = ?', args: [retailerId] },
    ]);
    if (!result.rowsAffected) throw new HttpError('SHOP-03', 'That retailer doesn’t exist.');
    res.json({ ok: true });
  });

  // Adds new retailers and updates existing ones. Nothing is saved if any row has a problem.
  admin.post('/retailers/import', async (req, res) => {
    const matched = new Set();
    const { byOwn, bySap, find } = findByCodes({
      rows: await db.all('SELECT * FROM retailers'), own: 'username', sap: 'customer_code', matched,
    });
    const bySfa = byField([...byOwn.values()], 'sfa_code');
    const taken = new Set(byOwn.keys());
    const list = readTable({
      table: req.body.table,
      headings: {
        name: ['name', 'entity name', 'retailer entity name', 'retailer', 'retailer name', 'shop', 'shop name', 'customer', 'customer name'],
        customer_code: ['customer code', 'sap customer code', 'sap customer id', 'sap code', 'customer id', 'customer no', 'customer number', 'code'],
        ship_to: ['ship to party', 'ship to', 'sap ship to party', 'sap ship to', 'ship to code', 'ship to party code'],
        sold_to: ['sold to party', 'sold to', 'sap sold to party', 'sap sold to', 'sold to code', 'sold to party code'],
        plant: ['plant', 'plant code', 'sap plant', 'sap plant code', 'spplnoplnt', 'supplying plant'],
        cutoff: ['cut off', 'cut off time', 'cutoff', 'cutoff time', 'order cut off'],
        username: ['username', 'user name', 'user', 'user id', 'login'],
        password: ['password'],
        email: ['email', 'email address', 'email id', 'e mail', 'mail id'],
        phone: ['phone', 'phone number', 'phone no', 'mobile', 'mobile number', 'mobile no', 'contact number'],
        address: ['address'],
        active: ['active', 'access'],
        type: ['store type', 'type', 'channel', 'outlet type'],
        so_name: ['so name', 'so', 'sales officer', 'sales officer name', 'executive name'],
        sfa_code: ['sfa store code', 'sfa code', 'sfa outlet code'],
        nilgiris_plant: ['nilgiris plant code', 'nilgiris plant', 'nilgiris store plant code', 'store plant code'],
      },
      required: ['name', 'customer_code', 'username', 'ship_to', 'sold_to'],
      unique: ['username', 'customer_code', 'sfa_code'],
      read(row) {
        // The ship-to party is what tells shops apart. A customer code beside a different one is the sold-to party.
        const code = row.ship_to || row.customer_code || row.sold_to;
        const cells = { ...row, customer_code: code, sold_to: row.sold_to || (row.customer_code !== code ? row.customer_code : '') };
        // Excel drops the zero from 09:30, and adds seconds.
        cells.cutoff = row.cutoff.replace(/^(\d:\d{2})/, '0$1').replace(/^(\d{2}:\d{2}):00$/, '$1');
        const sameSfa = !cells.username && !bySap.has(lower(cells.customer_code)) && bySfa.get(lower(cells.sfa_code));
        const current = find([cells.username || sameSfa?.username], cells.customer_code, cells.name);
        const given = Object.fromEntries(['name', 'customer_code', 'sold_to', 'plant', 'cutoff', 'email', 'phone', 'address', 'type', 'so_name', 'sfa_code', 'nilgiris_plant'].filter((name) => cells[name]).map((name) => [name, cells[name]]));
        const username = cells.username || current?.username || makeUsername(cells, taken);
        return {
          ...readRetailer({ ...current, ...given, username: current?.username ?? username }, current),
          password: cells.password && readPassword(cells.password), active: readYesNo(cells.active), current,
        };
      },
    });
    for (const r of list) {
      for (const [stores, field] of [[bySap, 'customer_code'], [bySfa, 'sfa_code']]) {
        const owner = stores.get(lower(r[field]));
        if (owner && owner !== r.current && !matched.has(owner.id)) throw retailerTaken(r)(field);
      }
      // A franchise store that can't be sent a code needs a password to get in.
      if (r.type === 'franchise' && !r.current && !r.password && !canGetCodes(r)) r.password = randomPassword();
    }
    // Scrambling passwords is slow on purpose, so a longer list could time out on a small server.
    if (list.filter((r) => r.password).length > 200) {
      throw new HttpError('IMP-09', 'Import at most 200 retailers with passwords at a time. Retailers who sign in with a code don’t need one.');
    }
    if (list.length > 5000) throw new HttpError('IMP-09', 'Import at most 5,000 retailers at a time.');

    const statements = await Promise.all(list.map(async (r) => {
      const passwordHash = r.password ? await hashPassword(r.password) : null;
      if (!r.current) return [insertRetailer(r, passwordHash ?? '')];
      return [
        updateRetailer(r, passwordHash, r.active, r.current.id),
        ...(passwordHash || r.active === 0 || r.type !== r.current.type ? [signOutEverywhere(r.current.id)] : []),
      ];
    }));
    const freed = ['customer_code', 'sfa_code'].flatMap((field) => list.filter((r) => r.current?.[field] && r.current[field] !== r[field])
      .map((r) => ({ sql: `UPDATE retailers SET ${field} = '' WHERE id = ?`, args: [r.current.id] })));
    await savingUnique(() => new HttpError('IMP-10', 'Your retailers changed while importing. Import the list again.'), () => db.batch([...freed, ...statements.flat()]));
    const credentials = list.filter((r) => r.password).map(({ name, username, password }) => ({ name, username, password }))
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ count: list.length, added: list.filter((r) => !r.current).length, credentials });
  });

  // -- Help --

  admin.get('/problems', async (req, res) => res.json({ problems: await problems.list() }));

  api.use(() => { throw new HttpError('SYS-03', 'That address isn’t part of the portal.'); });
  app.use('/api', api);

  // ---- Pages ----

  const worker = offlineWorker(PUBLIC);
  app.get('/sw.js', (req, res) => res.type('text/javascript').set('Cache-Control', 'no-cache').send(worker));
  app.use('/fonts', express.static(`${PUBLIC}fonts`, { maxAge: '30d', immutable: true }));
  app.use(express.static(PUBLIC, { extensions: ['html'] }));
  app.use(() => { throw new HttpError('SYS-03', 'There’s nothing at this address. Check it, or start from the order page.'); });

  /** Turns anything that was thrown into an error with a code. */
  function explain(error, req) {
    if (error instanceof HttpError) return error;
    if (error.type === 'entity.too.large') return new HttpError('SYS-04', 'That’s too much to send at once. Split it into smaller parts.');
    if (error.status === 404) return new HttpError('SYS-03', 'There’s nothing at this address.');
    if (error.status >= 400 && error.status < 500) return new HttpError('SYS-05', 'The server couldn’t read that. Reload the page and try again.');
    const place = `${req.method} ${req.path}`;
    const ref = problems.record({ code: 'SYS-01', place, who: req.retailer?.name ?? (req.staff?.name ?? ''), detail: error.stack ?? error });
    log.error(`SYS-01 ${ref}, ${place}:`, error);
    return new HttpError('SYS-01', 'Something went wrong on the server. Try again in a minute.', { ref });
  }

  let lastOutage = 0;
  /** Notes a database outage for the admin, once every ten minutes at most. */
  function noteOutage({ code, cause, message }, req) {
    log.error(`${code}, ${req.method} ${req.path}: ${cause?.message ?? message}`);
    if (Date.now() - lastOutage < 10 * 60_000) return;
    lastOutage = Date.now();
    problems.record({ code, place: `${req.method} ${req.path}`, detail: `The database couldn’t be used. ${cause?.message ?? message}` });
  }

  const TITLES = { 'SYS-01': 'Something went wrong', 'SYS-03': 'This page doesn’t exist', 'SIGN-01': 'You’re signed out' };

  app.use((thrown, req, res, next) => {
    if (res.headersSent) return next(thrown);
    const error = explain(thrown, req);
    const { code, status, message, extra } = error;
    if (status === 503) noteOutage(error, req);
    if (extra.retryAfter) res.set('Retry-After', String(extra.retryAfter));
    res.status(status);
    if (req.path.startsWith('/api/') && req.accepts(['json', 'html']) !== 'html') return res.json({ error: message, code, ...extra });
    res.type('html').send(errorPage({
      title: TITLES[code] ?? 'That didn’t work', text: message, code, ref: extra.ref, businessName: settings.values.businessName,
    }));
  });

  return app;
}
