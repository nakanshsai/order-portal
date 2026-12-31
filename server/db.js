import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createClient } from '@libsql/client';
import { HttpError } from './http.js';

const SCHEMA = [
  // What the admin has chosen on the Settings page, and the scrambled admin password.
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    unit TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    brand TEXT NOT NULL DEFAULT '',
    sap_sku TEXT NOT NULL DEFAULT '',
    pack_size TEXT NOT NULL DEFAULT '',
    mrp REAL
  )`,
  // `name` is the entity name as it is in the customer master. An empty `password_hash` means
  // the retailer signs in with one-time codes only.
  `CREATE TABLE IF NOT EXISTS retailers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    customer_code TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    retailer_id INTEGER,
    expires_at TEXT NOT NULL
  )`,
  // People who work for the business. `role` decides what they can do in the admin area.
  `CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1
  )`,
  // One-time sign-in codes. Both the request's id and the code are stored scrambled.
  `CREATE TABLE IF NOT EXISTS sign_in_codes (
    id_hash TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    contact TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT ''
  )`,
  // Retailer and product details are copied onto the order, so later edits to the
  // masters never change what was ordered.
  `CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number INTEGER NOT NULL UNIQUE,
    request_id TEXT NOT NULL UNIQUE,
    retailer_id INTEGER NOT NULL,
    retailer_name TEXT NOT NULL,
    retailer_email TEXT NOT NULL DEFAULT '',
    retailer_phone TEXT NOT NULL DEFAULT '',
    retailer_address TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    order_date TEXT NOT NULL,
    created_at TEXT NOT NULL,
    customer_code TEXT NOT NULL DEFAULT ''
  )`,
  // Each order has an 'order' email to the business, and a 'copy' to the retailer if
  // their email address is known. They succeed, fail and retry separately. `message` keeps
  // what was sent, so changing the wording later doesn't rewrite history.
  `CREATE TABLE IF NOT EXISTS order_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    recipient TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TEXT NOT NULL,
    UNIQUE (order_id, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    sku TEXT NOT NULL,
    name TEXT NOT NULL,
    unit TEXT NOT NULL DEFAULT '',
    qty INTEGER NOT NULL,
    brand TEXT NOT NULL DEFAULT '',
    sap_sku TEXT NOT NULL DEFAULT '',
    pack_size TEXT NOT NULL DEFAULT '',
    mrp REAL
  )`,
  // Files of orders uploaded by the team. The orders themselves point back here.
  `CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    saved_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  // Unexpected errors, so the admin can look up a reference someone reads out. Kept for 30 days.
  `CREATE TABLE IF NOT EXISTS problems (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ref TEXT NOT NULL,
    code TEXT NOT NULL,
    place TEXT NOT NULL DEFAULT '',
    who TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS order_items_order ON order_items (order_id)`,
  `CREATE INDEX IF NOT EXISTS orders_retailer ON orders (retailer_id, id)`,
  `CREATE INDEX IF NOT EXISTS orders_date ON orders (order_date)`,
  `CREATE INDEX IF NOT EXISTS order_emails_due ON order_emails (status, next_at)`,
  `CREATE INDEX IF NOT EXISTS sign_in_codes_contact ON sign_in_codes (contact, created_at)`,
];

// Columns added after the first version. A database made before then gets them when the portal
// starts, and keeps everything already in it.
const PRODUCT_DETAILS = {
  brand: `TEXT NOT NULL DEFAULT ''`, sap_sku: `TEXT NOT NULL DEFAULT ''`, pack_size: `TEXT NOT NULL DEFAULT ''`, mrp: 'REAL',
};
const ADDED = {
  products: PRODUCT_DETAILS,
  // `sap_at` is when the line was put in a file for SAP, and `sap_to` is which one: 'focused' for
  // BrandBridge's, or 'other' for the Nilgiris one. An order's lines can be split between the two.
  order_items: {
    ...PRODUCT_DETAILS, category: `TEXT NOT NULL DEFAULT ''`, sap_at: `TEXT NOT NULL DEFAULT ''`, sap_to: `TEXT NOT NULL DEFAULT ''`,
  },
  // `customer_code` is SAP's ship-to party. `sold_to` is empty when it's the same, and `cutoff` when it's the usual one.
  // `type` is franchise, chain or sfa. Only franchise stores sign in. `so_name` is the sales officer (SO) who looks after the store.
  retailers: {
    customer_code: `TEXT NOT NULL DEFAULT ''`, sold_to: `TEXT NOT NULL DEFAULT ''`, plant: `TEXT NOT NULL DEFAULT ''`, cutoff: `TEXT NOT NULL DEFAULT ''`,
    type: `TEXT NOT NULL DEFAULT 'franchise'`, so_name: `TEXT NOT NULL DEFAULT ''`, sfa_code: `TEXT NOT NULL DEFAULT ''`, nilgiris_plant: `TEXT NOT NULL DEFAULT ''`,
  },
  // `placed_by` is the team member who placed it for the shop. `sap_at` is when any of it was last put in a file for SAP.
  // `source` is store, chain or sfa. `reference` is the chain's PO number or the SFA order number.
  orders: {
    customer_code: `TEXT NOT NULL DEFAULT ''`, sold_to: `TEXT NOT NULL DEFAULT ''`, plant: `TEXT NOT NULL DEFAULT ''`,
    delivery_date: `TEXT NOT NULL DEFAULT ''`, placed_by: `TEXT NOT NULL DEFAULT ''`, sap_at: `TEXT NOT NULL DEFAULT ''`,
    source: `TEXT NOT NULL DEFAULT 'store'`, so_name: `TEXT NOT NULL DEFAULT ''`, reference: `TEXT NOT NULL DEFAULT ''`,
    po_expiry: `TEXT NOT NULL DEFAULT ''`, upload_id: `TEXT NOT NULL DEFAULT ''`, nilgiris_plant: `TEXT NOT NULL DEFAULT ''`,
  },
  // The team member who signed in. On a retailer's session, the one ordering for them. 0 is the main admin.
  sessions: { staff_id: 'INTEGER' },
};

// These need the added columns. An empty code can repeat, but a real one belongs to one row.
const LATE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS orders_delivery ON orders (delivery_date)`,
  `CREATE INDEX IF NOT EXISTS orders_upload ON orders (upload_id) WHERE upload_id != ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS products_sap_sku ON products (sap_sku COLLATE NOCASE) WHERE sap_sku != ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS retailers_customer_code ON retailers (customer_code COLLATE NOCASE) WHERE customer_code != ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS retailers_sfa_code ON retailers (sfa_code COLLATE NOCASE) WHERE sfa_code != ''`,
];

async function upgrade(client) {
  for (const [table, added] of Object.entries(ADDED)) {
    const { columns } = await client.execute(`SELECT * FROM ${table} LIMIT 0`);
    for (const [name, type] of Object.entries(added)) {
      if (columns.includes(name)) continue;
      try {
        await client.execute(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      } catch (error) {
        // Another copy of the portal, starting at the same moment, may have just added it.
        if (!/duplicate column/i.test(String(error?.message))) throw error;
      }
    }
  }
  await client.batch(LATE_INDEXES, 'write');
}

/**
 * The code for a database that can't be used at the moment, or an empty string if the error is
 * about the statement itself, such as a code that's already taken.
 */
export function databaseProblem(error) {
  const code = String(error?.code ?? '');
  const message = String(error?.message ?? error);
  if (code.startsWith('URL_')) return 'SYS-09';
  if (/HTTP status 401/.test(message)) return 'SYS-07';
  if (/HTTP status 40[34]/.test(message) || /BLOCKED|SQLITE_(FULL|READONLY|AUTH)/.test(code) || /operation was blocked/i.test(message)) return 'SYS-08';
  const unreachable = /^(SERVER_ERROR|HRANA_|SQLITE_(BUSY|LOCKED|IOERR|CANTOPEN|PROTOCOL))/.test(code)
    || /fetch failed|terminated|ConnectionFailed|database is locked/i.test(message)
    || error instanceof SyntaxError // Something that isn't a database answered.
    || ['TimeoutError', 'AbortError'].includes(error?.name);
  return unreachable ? 'SYS-02' : '';
}

/** True when the request never reached the database, so sending it again can't do anything twice. */
function neverArrived(error) {
  for (let cause = error; cause; cause = cause.cause) {
    if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'SQLITE_BUSY', 'UND_ERR_CONNECT_TIMEOUT'].includes(cause.code)) return true;
  }
  return false;
}

const TOO_LONG = 20_000;
const WAITS = [250, 1000];
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Fails after a while instead of leaving someone looking at a page that never answers. */
async function inTime(work, ms) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('The database took too long to answer.'), { name: 'TimeoutError' })), ms);
  });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/**
 * Runs something on the database, trying again after a short hiccup. Reading is always safe to
 * repeat. Saving is only repeated if the first try never arrived.
 */
async function attempt(work, { reading, tooLong }) {
  for (let turn = 0; ; turn += 1) {
    try {
      return await inTime(work(), tooLong);
    } catch (error) {
      const code = databaseProblem(error);
      if (!code) throw error;
      if (code === 'SYS-02' && turn < WAITS.length && error.name !== 'TimeoutError' && (reading || neverArrived(error))) {
        await sleep(WAITS[turn]);
        continue;
      }
      const problem = new HttpError(code, 'The portal can’t reach its records right now. Wait a minute, then try again.', { retryAfter: 30 });
      problem.cause = error;
      throw problem;
    }
  }
}

/**
 * `url` is a local file (file:data/orders.db) or a hosted Turso address (libsql://...). Tests can
 * give their own `client`.
 */
export async function openDb({ url, authToken, client, tooLong = TOO_LONG }) {
  if (url?.startsWith('file:')) mkdirSync(dirname(url.slice('file:'.length)), { recursive: true });
  client ??= createClient({ url, authToken: authToken || undefined });
  await client.batch(SCHEMA, 'write');
  await upgrade(client);

  const plain = (result) => result.rows.map((row) => ({ ...row }));
  const execute = (sql, args) => attempt(() => client.execute({ sql, args }), { reading: /^\s*SELECT\b/i.test(sql), tooLong });
  return {
    all: async (sql, args = []) => plain(await execute(sql, args)),
    get: async (sql, args = []) => plain(await execute(sql, args))[0],
    run: (sql, args = []) => execute(sql, args),
    /** Runs every statement, or none of them. */
    batch: (statements) => attempt(() => client.batch(statements, 'write'), { reading: false, tooLong }),
    close: () => client.close(),
  };
}

export const isUniqueError = (error) => /UNIQUE constraint/i.test(String(error?.message));
