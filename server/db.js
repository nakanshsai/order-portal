import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createClient } from '@libsql/client';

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
  order_items: PRODUCT_DETAILS,
  retailers: { customer_code: `TEXT NOT NULL DEFAULT ''` },
  orders: { customer_code: `TEXT NOT NULL DEFAULT ''` },
};

// These need the added columns. An empty code can repeat, but a real one belongs to one row.
const UNIQUE_CODES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS products_sap_sku ON products (sap_sku COLLATE NOCASE) WHERE sap_sku != ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS retailers_customer_code ON retailers (customer_code COLLATE NOCASE) WHERE customer_code != ''`,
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
  await client.batch(UNIQUE_CODES, 'write');
}

/** `url` is a local file (file:data/orders.db) or a hosted Turso address (libsql://...). */
export async function openDb({ url, authToken }) {
  if (url.startsWith('file:')) mkdirSync(dirname(url.slice('file:'.length)), { recursive: true });
  const client = createClient({ url, authToken: authToken || undefined });
  await client.batch(SCHEMA, 'write');
  await upgrade(client);

  const plain = (result) => result.rows.map((row) => ({ ...row }));
  return {
    all: async (sql, args = []) => plain(await client.execute({ sql, args })),
    get: async (sql, args = []) => plain(await client.execute({ sql, args }))[0],
    run: (sql, args = []) => client.execute({ sql, args }),
    /** Runs every statement, or none of them. */
    batch: (statements) => client.batch(statements, 'write'),
    close: () => client.close(),
  };
}

export const isUniqueError = (error) => /UNIQUE constraint/i.test(String(error?.message));
