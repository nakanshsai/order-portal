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
    active INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS retailers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    retailer_id INTEGER,
    expires_at TEXT NOT NULL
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
    created_at TEXT NOT NULL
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
    qty INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS order_items_order ON order_items (order_id)`,
  `CREATE INDEX IF NOT EXISTS orders_retailer ON orders (retailer_id, id)`,
  `CREATE INDEX IF NOT EXISTS orders_date ON orders (order_date)`,
  `CREATE INDEX IF NOT EXISTS order_emails_due ON order_emails (status, next_at)`,
];

/** `url` is a local file (file:data/orders.db) or a hosted Turso address (libsql://...). */
export async function openDb({ url, authToken }) {
  if (url.startsWith('file:')) mkdirSync(dirname(url.slice('file:'.length)), { recursive: true });
  const client = createClient({ url, authToken: authToken || undefined });
  await client.batch(SCHEMA, 'write');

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
