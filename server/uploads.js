import { createHash, randomUUID } from 'node:crypto';
import { decodeText, isOldExcel, isXlsx } from '../public/js/decode.js';
import { parseTable } from './csv.js';
import { isUniqueError } from './db.js';
import { isDate, sayDate } from './delivery.js';
import { HttpError, text } from './http.js';
import { readXlsx } from './read-xlsx.js';
import { fileByMc } from './sap.js';
import { GUIDE, LISTS } from './templates.js';

/** What can be uploaded, and what its orders' own number is called. */
export const SOURCES = {
  sfa: { label: 'SFA', number: 'SFA order' },
  chain: { label: 'Chain outlet', number: 'PO' },
  store: { label: 'Franchise store', number: 'PO' },
};
const MOST_LINES = 20_000;
const MOST_ORDERS = 1000;
const MOST_PRODUCTS = 1000; // In one order, as on the order page.
/** What belongs to an order, not to one line of it. */
const GROUPED = ['reference', 'storeCode', 'store', 'so', 'date', 'expiry', 'note', 'address'];

/**
 * The columns that are understood, by heading, the best one first. Spaces, capitals and signs don't
 * matter. A column is used once, so in a sheet with both Code and Material, Material is the name. The
 * SFA report (FieldAssist) has four quantities. Qty ( Unit ) is the one in pieces.
 */
const HEADINGS = {
  status: ['status', 'order status', 'delivery status'],
  date: ['order date', 'po date', 'purchase order date', 'date'],
  expiry: ['po expiry date', 'po expiry', 'po expiration date', 'po valid till', 'po valid upto', 'expiry date', 'expiry', 'valid till', 'valid until', 'valid upto'],
  storeCode: ['ship to party', 'ship to', 'ship to code', 'sap customer code', 'customer code', 'store code', 'outlet erp id', 'outlet code', 'retailer code', 'shop code', 'site code', 'site'],
  store: ['store name', 'outlet name', 'retailer name', 'customer name', 'shop name', 'site name', 'entity name', 'store', 'outlet', 'retailer', 'customer', 'shop'],
  so: ['so name', 'sales officer name', 'sales officer', 'executive name', 'sales executive', 'sales executive name', 'salesman name', 'salesman', 'so', 'user'],
  code: ['sap sku id', 'sap sku', 'sap article', 'article', 'article code', 'article no', 'article number', 'sku code', 'sku id', 'item code', 'product code', 'product erp id', 'material code', 'material no', 'material number', 'sku', 'code', 'material'],
  name: ['sku name', 'sku des', 'sku desc', 'sku description', 'product name', 'product', 'item name', 'item', 'item description', 'article description', 'material description', 'material name', 'description', 'discription', 'material', 'name'],
  qty: ['qty unit', 'po qty', 'po quantity', 'order qty', 'order quantity', 'ordered qty', 'quantity', 'qty'],
  note: ['remarks', 'remark', 'notes', 'note'],
  // Only for the list of stores and products that aren't here yet.
  mc: ['secondary category', 'mc', 'merchandise category', 'category'],
  mrp: ['product mrp', 'mrp'],
  address: ['address', 'store address', 'outlet address'],
};
const PO_NUMBER = ['po number', 'po no', 'purchase order number', 'purchase order no', 'purchase order', 'customer po', 'po'];
const ORDER_NUMBER = ['order no', 'order number', 'order id', 'order code', 'sfa order no', 'sfa order number'];
const REFERENCE = { sfa: [...ORDER_NUMBER, ...PO_NUMBER], chain: [...PO_NUMBER, ...ORDER_NUMBER], store: [...PO_NUMBER, ...ORDER_NUMBER] };

/** What an SFA report can't do without. If SFA renames one of these, the file is refused, not half read. */
const SFA_NEEDS = { reference: 'the order number (Order No)', storeCode: 'the store’s code (Outlet Erp Id)', so: 'the SO name (User)', code: 'the product’s code (Product ErpId)', qty: 'the quantity (Qty ( Unit ))' };

const lower = (value) => value.toLowerCase();
const squash = (value) => lower(value).replace(/[^a-z0-9]+/g, '');
const sameName = (value) => lower(value).replace(/\s+/g, ' ').trim();
const noZeros = (value) => lower(value).replace(/^0+(?=.)/, '');
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Which column holds what, or null if this row isn't a row of headings. */
function findColumns(cells, source) {
  const headings = cells.map(squash);
  const at = {};
  const used = new Set();
  for (const [field, aliases] of Object.entries({ reference: REFERENCE[source], ...HEADINGS })) {
    for (const alias of aliases) {
      const column = headings.findIndex((heading, index) => heading === squash(alias) && !used.has(index));
      if (column < 0) continue;
      at[field] = column;
      used.add(column);
      break;
    }
  }
  if (source === 'sfa') {
    const lost = Object.keys(SFA_NEEDS).filter((field) => at[field] === undefined).map((field) => SFA_NEEDS[field]);
    if (lost.length && lost.length < 3) throw new HttpError('UPL-03', `This report has no column for ${lost.join(', or ')}. If SFA has renamed it, change the heading back in Excel, and upload it again.`);
  }
  return at.qty !== undefined && (at.code !== undefined || at.name !== undefined) ? at : null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** Reads a day written the Indian way, such as 31/01/2026, 31.01.26 or 31-Jan-2026, as 2026-01-31. Null if it isn't one. */
export function readDay(value) {
  const clean = value.trim().replace(/[ T]\d{1,2}:\d{2}.*$/, '');
  let [, year, month, day] = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(clean) ?? [];
  if (!year) {
    [, day, month, year] = /^(\d{1,2})[-/. ]+(\d{1,2}|[a-z]{3,9})[-/., ]+(\d{4}|\d{2})$/i.exec(clean) ?? [];
    if (!year) return null;
    if (!/^\d/.test(month)) month = String(MONTHS.indexOf(lower(month).slice(0, 3)) + 1);
  }
  const iso = `${year.padStart(4, '20')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  return isDate(iso) ? iso : null;
}

/** The rows of an Excel or CSV file, by sheet. */
function readSheets(bytes) {
  if (!bytes?.length) throw new HttpError('UPL-01', 'That file is empty. Choose another one.');
  if (isOldExcel(bytes)) throw new HttpError('UPL-02', 'That’s an old Excel file (.xls), or one with a password. In Excel, choose File, Save As, Excel Workbook (.xlsx), and upload that.');
  if (isXlsx(bytes)) return readXlsx(bytes);
  const content = decodeText(bytes);
  if (content === null || /^\s*(<|%PDF)/.test(content)) throw new HttpError('UPL-01', 'That isn’t an Excel or CSV file. Open it in Excel, save it as .xlsx, and upload that.');
  return [{ name: '', hidden: false, rows: parseTable(content).map((cells, index) => ({ at: index + 1, cells })) }];
}

/** Finds a row by any of its codes. Zeros at the start only matter when two codes differ by them. */
function codeFinder(rows, fields) {
  const exact = new Map();
  const loose = new Map();
  for (const field of fields) {
    for (const row of rows) {
      if (!row[field]) continue;
      if (!exact.has(lower(row[field]))) exact.set(lower(row[field]), row);
      const short = noZeros(row[field]);
      loose.set(short, loose.has(short) && loose.get(short) !== row ? null : row);
    }
  }
  return (code) => exact.get(lower(code)) ?? loose.get(noZeros(code)) ?? undefined;
}

export function createUploads({ db, settings }) {
  /** Turns the file's rows into orders, in the order they come in. Nothing is matched to the masters yet. */
  function readOrders({ bytes, source, form }) {
    const sheets = { read: [], skipped: [] };
    const groups = new Map();
    const cancelled = new Set();
    const empty = new Set();
    const leftOut = [];
    let blank = 0;
    let lines = 0;
    for (const { name: sheet, hidden, rows } of readSheets(bytes)) {
      if (sheet === GUIDE) continue; // Its example isn't an order.
      const where = (at) => `row ${at}${sheet ? ` of ${sheet}` : ''}`;
      let columns = null;
      let before = null;
      for (const { at, cells } of rows) {
        const headings = findColumns(cells, source);
        if (headings) { // Some sheets repeat their headings above each part, with the columns moved.
          columns = headings;
          continue;
        }
        if (!columns) continue;
        const cell = (field) => (cells[columns[field]] ?? '').replace(/^'(?=[=+\-@])/, '').replace(/\s+/g, ' ').trim();
        const row = Object.fromEntries(GROUPED.map((field) => [field, cell(field)]));
        // A PO number or store that's only on the first row of its order counts for the rows below it too.
        const given = (field) => row[field] && row[field] !== before[field];
        if (before && !given('reference') && !given('storeCode') && !given('store')) {
          for (const field of Object.keys(row)) row[field] ||= before[field];
        }
        const [code, name, qty] = [cell('code'), cell('name'), cell('qty').replace(/,/g, '')];
        if (row.reference || row.storeCode || row.store) before = row;
        if (!qty || /^(0+(\.0*)?|-)$/.test(qty)) {
          if (code || name) blank += 1;
          if (row.reference) empty.add(row.reference);
          continue;
        }
        if (!code && (!name || /^(grand |sub ?)?total\b/i.test(name))) {
          leftOut.push(where(at));
          continue;
        }
        if (/^cancel/i.test(cell('status'))) {
          cancelled.add(row.reference || where(at));
          continue;
        }
        lines += 1;
        if (lines > MOST_LINES) throw new HttpError('UPL-04', `Upload at most ${MOST_LINES.toLocaleString('en-IN')} lines at a time. Split the file, or choose fewer days.`);
        const reference = row.reference || form.reference;
        const key = JSON.stringify([reference, row.storeCode || row.store, reference ? '' : row.date].map(lower));
        if (!groups.has(key)) groups.set(key, { reference, ...Object.fromEntries(GROUPED.slice(1).map((field) => [field, ''])), where: where(at), lines: [] });
        const group = groups.get(key);
        for (const field of GROUPED.slice(1)) group[field] ||= row[field];
        group.lines.push({ code, name, qty, mc: cell('mc'), mrp: cell('mrp'), where: where(at) });
      }
      if (columns || !LISTS.includes(sheet)) (columns ? sheets.read : sheets.skipped).push(hidden ? `${sheet} (hidden)` : sheet);
    }
    if (!sheets.read.length) {
      throw new HttpError('UPL-03', 'No heading row was found. One row needs headings for the product and the quantity, such as SKU code and Quantity.');
    }
    if (!groups.size && !cancelled.size) throw new HttpError('UPL-05', 'No quantities were found in that file. Fill in the Quantity column, and upload it again.');
    if (groups.size > MOST_ORDERS) throw new HttpError('UPL-04', `Upload at most ${MOST_ORDERS.toLocaleString('en-IN')} orders at a time. Split the file, or choose fewer days.`);
    for (const { reference } of groups.values()) empty.delete(reference);
    for (const reference of cancelled) empty.delete(reference);
    return { sheets, groups: [...groups.values()], cancelled: [...cancelled], leftOut, blank, empty: empty.size };
  }

  /**
   * Works out what an upload would save. Every order is ready, already here, or has problems. One with
   * a problem is held back as a whole, so an order is never saved with lines missing.
   */
  async function plan({ bytes, source, form, today }) {
    const { sheets, groups, cancelled, leftOut, blank, empty } = readOrders({ bytes, source, form });
    const [retailers, products] = await Promise.all([db.all('SELECT * FROM retailers'), db.all('SELECT * FROM products')]);
    // SFA has each store's SAP customer number. A store can also have an SFA code of its own, which counts first.
    const codes = source === 'sfa' ? ['sfa_code', 'customer_code'] : ['customer_code'];
    const codeOf = (row) => codes.map((field) => row[field]).find(Boolean);
    const storeByCode = codeFinder(retailers, codes);
    const storesByName = Map.groupBy(retailers, (row) => sameName(row.name));
    const productByCode = codeFinder(products, ['sap_sku', 'sku']);
    const productsByName = Map.groupBy(products, (row) => sameName(row.name));
    const fileOf = fileByMc(settings.values);
    const { maxQuantity } = settings.values;
    const newProducts = new Map();

    function findStore({ storeCode, store }, notes) {
      if (!storeCode && !store) {
        const chosen = retailers.find(({ id }) => id === form.retailer);
        if (!chosen) throw new HttpError('UPL-06', 'No store is given. Choose one above, or add a Store code column.');
        return chosen;
      }
      const found = storeCode && storeByCode(storeCode);
      if (found) return found;
      // A name only counts while the store here has no code of this kind, or the file gives none.
      const named = (store ? storesByName.get(sameName(store)) ?? [] : []).filter((row) => !storeCode || !codeOf(row));
      const said = [storeCode, store].filter(Boolean).join(', ');
      if (named.length > 1) throw new HttpError('UPL-06', `${named.length} stores are called ${store}. Add a Store code column, so the right one is used.`);
      if (!named.length) {
        const [other, ...more] = storeCode && store ? storesByName.get(sameName(store)) ?? [] : [];
        if (other && !more.length) throw new HttpError('UPL-06', `${store} has the code ${codeOf(other)} here, but ${storeCode} in the file. Correct whichever is wrong.`);
        throw new HttpError('UPL-06', `${said} isn’t under Retailers. Add it, or correct its code.`);
      }
      if (storeCode) notes.push(`Matched by name, because ${storeCode} isn’t on any store.`);
      return named[0];
    }

    function findProduct({ code, name, mc, mrp }) {
      if (code) {
        const found = productByCode(code);
        if (!found) newProducts.set(lower(code), { code, name, mc, mrp });
        if (!found) throw new HttpError('UPL-06', `${[code, name].filter(Boolean).join(', ')} isn’t under Products.`);
        return found;
      }
      const named = productsByName.get(sameName(name)) ?? [];
      if (named.length !== 1) throw new HttpError('UPL-06', named.length ? `${named.length} products are called ${name}. Add their codes.` : `${name} isn’t under Products.`);
      return named[0];
    }

    /** Reads a day, or notes what's wrong with it. */
    const dayOf = (value, label, problems) => {
      const day = value ? readDay(value) : '';
      if (day === null) problems.push(`${label} ${value} can’t be read. Write it like 31/01/2026.`);
      return day ?? '';
    };

    const orders = groups.map((group) => {
      const problems = [];
      const notes = [];
      /** Notes a problem with one part of the order, and carries on, so everything wrong is found at once. */
      const attempt = (work) => {
        try { return work(); } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          if (!problems.includes(error.message)) problems.push(error.message);
          return undefined;
        }
      };
      const retailer = attempt(() => findStore(group, notes));
      const unknown = !retailer && (group.storeCode || group.store) && !storesByName.has(sameName(group.store));
      if (retailer && !retailer.active) problems.push(`${retailer.name} is blocked. Allow them again under Retailers first.`);

      const items = new Map();
      for (const line of group.lines) {
        const product = attempt(() => findProduct(line));
        const qty = Number(line.qty);
        if (!Number.isInteger(qty) || qty < 1 || qty > maxQuantity) {
          problems.push(`The quantity ${line.qty} in ${line.where} must be a whole number from 1 to ${maxQuantity}.`);
        } else if (product) {
          const item = items.get(product.id) ?? { product, qty: 0, times: 0 };
          items.set(product.id, { product, qty: item.qty + qty, times: item.times + 1 });
        }
      }
      const list = [...items.values()];
      const twice = list.filter(({ times }) => times > 1);
      if (twice.length) notes.push(`${twice.map(({ product }) => product.name).slice(0, 3).join(', ')}${twice.length > 3 ? ` and ${twice.length - 3} more` : ''}: listed more than once, so the quantities are added up.`);
      if (list.some(({ qty }) => qty > maxQuantity)) problems.push(`A product adds up to more than ${maxQuantity}, the largest quantity under Settings.`);
      if (list.length > MOST_PRODUCTS) problems.push(`An order can have at most ${MOST_PRODUCTS.toLocaleString('en-IN')} products.`);
      const off = list.filter(({ product }) => !product.active);
      if (off.length) notes.push(`${plural(off.length, 'product')} can’t be ordered by stores at the moment: ${off.map(({ product }) => product.name).slice(0, 3).join(', ')}.`);

      const orderDate = dayOf(group.date, 'The order date', problems) || today;
      if (orderDate > today) problems.push(`The order date, ${sayDate(orderDate)}, hasn’t come yet.`);
      const expiry = dayOf(group.expiry, 'The PO expiry date', problems) || form.expiry;
      if (expiry && expiry < form.delivery) notes.push(`This PO expires on ${sayDate(expiry)}, before the delivery day.`);
      const so = group.so || form.so || retailer?.so_name || '';
      if (!so) notes.push('No SO name.');
      if (source === 'chain' && !group.reference) notes.push('No PO number, so SAP gets the usual wording from Settings.');
      if (source === 'chain' && !expiry) notes.push('No PO expiry date.');
      for (const [value, label, max] of [[group.reference, `The ${SOURCES[source].number} number`, 35], [so, 'The SO name', 60], [group.note, 'The note', 500]]) {
        attempt(() => text(value, label, { max }));
      }

      // The same order has the same id however often its file is uploaded.
      const same = createHash('sha256').update(JSON.stringify(list.map(({ product, qty }) => [product.id, qty]).sort(([a], [b]) => a - b))).digest('hex').slice(0, 24);
      const requestId = !retailer ? '' : group.reference
        ? [source, ...(source === 'sfa' ? [] : [retailer.id]), lower(group.reference)].join(':')
        : [source, retailer.id, orderDate, form.delivery, same].join(':');
      const files = list.map(({ product }) => fileOf(product.category));
      return {
        requestId, retailer, reference: group.reference, so, orderDate, expiry, note: group.note, where: group.where, items: list, problems, notes,
        newStore: unknown ? { code: group.storeCode, name: group.store, so, address: group.address } : null,
        store: retailer?.name ?? (group.store || group.storeCode), qty: list.reduce((sum, { qty }) => sum + qty, 0), lines: group.lines.length,
        focused: files.filter((file) => file === 'focused').length, other: files.filter((file) => file === 'other').length, noMc: files.filter((file) => !file).length,
      };
    });

    const seen = new Set();
    for (const order of orders) {
      if (!order.requestId) continue;
      if (seen.has(order.requestId)) order.problems.push('This order is in the file twice, with its store written in two ways.');
      seen.add(order.requestId);
    }

    // What's here already, so a file uploaded again adds only what's new.
    const cancelledIds = source === 'sfa' ? cancelled.map((reference) => `sfa:${lower(reference)}`) : [];
    const here = await db.all(`SELECT o.id, o.number, o.status, o.request_id, o.reference, i.product_id, i.qty FROM orders o JOIN order_items i ON i.order_id = o.id
      WHERE o.status != 'cancelled' AND o.request_id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...seen, ...cancelledIds])]);
    const hereById = Map.groupBy(here, (row) => row.request_id);
    for (const order of orders) {
      const saved = hereById.get(order.requestId);
      if (!saved) continue;
      order.number = saved[0].number;
      const quantities = new Map(saved.map((row) => [row.product_id, row.qty]));
      order.changed = quantities.size !== order.items.length || order.items.some(({ product, qty }) => quantities.get(product.id) !== qty);
    }
    return {
      orders, sheets, leftOut, blank, empty, cancelled: cancelled.length, newProducts: [...newProducts.values()],
      cancelledHere: cancelledIds.map((requestId) => hereById.get(requestId)?.[0]).filter(Boolean).map(({ number, reference }) => ({ number, reference })),
    };
  }

  const stateOf = (order) => (order.number ? 'here' : order.problems.length ? 'problem' : 'ready');

  /** What an upload would do, for the page to show before anything is saved. */
  async function check(upload) {
    const { orders, ...about } = await plan(upload);
    return {
      ...about,
      delivery: upload.form.delivery,
      ready: orders.filter((order) => stateOf(order) === 'ready').length,
      newStores: [...new Map(orders.filter((order) => order.newStore).map(({ newStore }) => [lower(newStore.code || newStore.name), newStore])).values()],
      orders: orders.map((order) => ({
        state: stateOf(order), number: order.number, changed: order.changed, reference: order.reference, store: order.store, so: order.so,
        order_date: order.orderDate, po_expiry: order.expiry, products: order.items.length, lines: order.lines, qty: order.qty,
        focused: order.focused, other: order.other, noMc: order.noMc, where: order.where, problems: order.problems, notes: order.notes,
      })),
    };
  }

  /** Saves the orders that are ready, all of them or none. `expect` is how many the page showed. */
  async function save({ name, by, now, expect, ...upload }) {
    const { source, form } = upload;
    const ready = (await plan(upload)).orders.filter((order) => stateOf(order) === 'ready');
    if (ready.length !== expect) throw new HttpError('UPL-07', 'Something changed since this file was checked, so nothing was saved this time. Check it again.');
    if (!ready.length) throw new HttpError('UPL-08', 'There are no orders to save in this file.');
    const uploadId = randomUUID();
    const ids = JSON.stringify(ready.map((order) => order.requestId));
    const FIELDS = ['sku', 'sap_sku', 'name', 'brand', 'category', 'pack_size', 'mrp', 'unit'];
    try {
      await db.batch([
        { sql: 'INSERT INTO uploads (id, source, name, saved_by, created_at) VALUES (?, ?, ?, ?, ?)', args: [uploadId, source, name, by, now.toISOString()] },
        // An order that was cancelled here can be uploaded again.
        { sql: `UPDATE orders SET request_id = request_id || ' cancelled ' || id WHERE status = 'cancelled' AND request_id IN (SELECT value FROM json_each(?))`, args: [ids] },
        ...ready.flatMap(({ requestId, retailer, ...order }) => [
          {
            sql: `INSERT INTO orders (number, request_id, source, upload_id, reference, po_expiry, so_name, retailer_id, retailer_name, retailer_email, retailer_phone,
                                      retailer_address, customer_code, sold_to, plant, nilgiris_plant, note, order_date, delivery_date, placed_by, created_at)
                  VALUES ((SELECT MAX(?, COALESCE(MAX(number), 0) + 1) FROM orders), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [settings.values.orderNumberFrom, requestId, source, uploadId, order.reference, order.expiry, order.so, retailer.id, retailer.name, retailer.email, retailer.phone,
              retailer.address, retailer.customer_code, retailer.sold_to, retailer.plant, retailer.nilgiris_plant, order.note, order.orderDate, form.delivery, by, now.toISOString()],
          },
          {
            sql: `INSERT INTO order_items (order_id, product_id, qty, ${FIELDS.join(', ')})
                  SELECT o.id, j.value ->> 'id', j.value ->> 'qty', ${FIELDS.map((field) => `j.value ->> '${field}'`).join(', ')}
                  FROM orders o, json_each(?) j WHERE o.request_id = ? ORDER BY j.key`,
            args: [JSON.stringify(order.items.map(({ product, qty }) => ({ ...Object.fromEntries(['id', ...FIELDS].map((field) => [field, product[field]])), qty }))), requestId],
          },
        ]),
      ]);
    } catch (error) {
      throw isUniqueError(error) ? new HttpError('UPL-07', 'Someone else has just uploaded some of these orders, so nothing was saved this time. Check the file again.') : error;
    }
    return { id: uploadId, ...await db.get('SELECT COUNT(*) AS count, MIN(number) AS first, MAX(number) AS last FROM orders WHERE upload_id = ?', [uploadId]) };
  }

  /** The newest uploads, with how much of each still has to go to SAP. */
  const recent = () => db.all(
    `SELECT u.*, COUNT(DISTINCT o.id) AS orders, MIN(o.number) AS first, MAX(o.number) AS last, MIN(o.delivery_date) AS delivery_date,
            COUNT(DISTINCT CASE WHEN o.status != 'cancelled' THEN o.id END) AS live,
            COUNT(DISTINCT CASE WHEN o.status = 'new' AND o.sap_at = '' THEN o.id END) AS untouched,
            COUNT(CASE WHEN o.status != 'cancelled' AND i.sap_at = '' THEN 1 END) AS waiting
     FROM (SELECT * FROM uploads ORDER BY created_at DESC LIMIT 20) u JOIN orders o ON o.upload_id = u.id JOIN order_items i ON i.order_id = o.id
     GROUP BY u.id ORDER BY u.created_at DESC`);

  /** Cancels an upload's orders, except those already in a SAP file or being worked on. */
  async function cancel(uploadId) {
    if (!(await db.get('SELECT id FROM uploads WHERE id = ?', [uploadId]))) throw new HttpError('UPL-09', 'That upload doesn’t exist.');
    const { rowsAffected } = await db.run(`UPDATE orders SET status = 'cancelled' WHERE upload_id = ? AND status = 'new' AND sap_at = ''`, [uploadId]);
    return { count: rowsAffected };
  }

  return { check, save, recent, cancel };
}
