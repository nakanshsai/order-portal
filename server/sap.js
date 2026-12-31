import { randomUUID } from 'node:crypto';
import { excelDay, toXlsx } from './xlsx.js';
import { fill } from './settings.js';

/** The headings of SAP's upload sheet, spelt and spaced exactly as in the sheet the SAP team uses. */
const HEADINGS = ['Doc Type', 'Sales. Org', 'Dist. Channel', 'Division', 'Sold to Party', 'Ship to Party ', 'PO Number', 'Date',
  'Article', 'Discription', 'Qty', 'Plant ', 'Text'];

/** Codes made of digits are numbers in SAP's sheet. One that starts with 0, or is too long for Excel, stays text. */
const code = (value) => (/^[1-9]\d{0,14}$/.test(value) ? Number(value) : value);

/** Up to three names, and how many more there are. */
const some = (names) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

export const isSplit = (values) => values.focusedMcs.length > 0;

/**
 * Says which SAP file a product goes in, from its MC: 'focused' for BrandBridge's, or 'other' for the
 * Nilgiris one. Empty means it can't be told, because the product has no MC.
 */
export function fileByMc(values) {
  const focused = new Set(values.focusedMcs.map((mc) => mc.toLowerCase()));
  return (mc) => {
    if (!focused.size) return 'focused';
    if (!mc) return '';
    return focused.has(mc.toLowerCase()) ? 'focused' : 'other';
  };
}

/**
 * The orders that SAP can take, for one delivery day or one upload. Each has only the lines that
 * belong in `file`. The rest are listed with what they lack, because SAP would refuse them. `again`
 * includes lines that are already in an earlier file, and `plant` only narrows BrandBridge's.
 */
export async function sapOrders(db, values, { date, upload, source, plant, again, file = 'focused' }) {
  const day = values.sapDate === 'delivery' ? 'delivery_date' : 'order_date';
  const where = [[date, 'o.delivery_date = ?'], [upload, 'o.upload_id = ?'], [source, 'o.source = ?']].filter(([value]) => value);
  // An order placed before its codes were known uses the ones added since.
  const rows = await db.all(
    `SELECT o.id, o.number, o.retailer_name, o.source, o.reference, o.po_expiry, o.${day} AS day, o.sap_at AS order_sap_at,
            COALESCE(NULLIF(o.so_name, ''), r.so_name, '') AS so_name,
            COALESCE(NULLIF(o.customer_code, ''), r.customer_code, '') AS customer_code,
            COALESCE(NULLIF(o.sold_to, ''), r.sold_to, '') AS sold_to,
            COALESCE(NULLIF(o.plant, ''), r.plant, '') AS plant,
            COALESCE(NULLIF(o.nilgiris_plant, ''), r.nilgiris_plant, '') AS nilgiris_plant,
            (SELECT COUNT(*) FROM orders e WHERE e.retailer_id = o.retailer_id AND e.${day} = o.${day} AND e.id <= o.id) AS turn,
            i.id AS item, i.name AS product, i.qty, i.sap_at, i.sap_to, COALESCE(NULLIF(i.sap_sku, ''), p.sap_sku, '') AS article,
            COALESCE(NULLIF(i.category, ''), p.category, '') AS mc
     FROM orders o JOIN order_items i ON i.order_id = o.id
     LEFT JOIN retailers r ON r.id = o.retailer_id LEFT JOIN products p ON p.id = i.product_id
     WHERE ${where.map(([, condition]) => condition).join(' AND ')} AND o.status != 'cancelled' ORDER BY o.id, i.id`, where.map(([value]) => value));
  const fileOf = fileByMc(values);
  // A line that has been in a file stays with that one, even if its MC is moved to the other later.
  for (const row of rows) row.file = row.sap_to || fileOf(row.mc);

  const orders = [...Map.groupBy(rows, (row) => row.id).values()].map((all) => {
    // Before there were two files, only the order was marked, and all of it had gone in BrandBridge's.
    if (all[0].order_sap_at && !all.some((line) => line.sap_at)) {
      for (const line of all) Object.assign(line, { sap_at: line.order_sap_at, file: 'focused' });
    }
    const [{ id, number, retailer_name: name, order_sap_at, ...order }] = all;
    if (file === 'other') order.plant = order.nilgiris_plant || values.nilgirisPlant;
    const mine = all.filter((line) => line.file === file);
    const lines = mine.filter((line) => again || !line.sap_at);
    const unknown = all.filter((line) => !line.file).map((line) => line.product);
    const noArticle = lines.filter((line) => !line.article).map((line) => line.product);
    const missing = [
      !order.customer_code && 'ship-to party',
      !order.plant && (file === 'other' ? 'Nilgiris plant code' : 'plant'),
      file === 'other' && !values.nilgirisSalesOrg && 'Nilgiris sales organisation, under Settings',
      noArticle.length > 0 && `SAP SKU ID for ${some(noArticle)}`,
      unknown.length > 0 && `MC for ${some(unknown)}`,
    ].filter(Boolean);
    // An order whose lines all lack an MC could belong to either file, so it's listed under one of them.
    const listed = lines.length > 0 || (unknown.length > 0 && !mine.length && file === 'focused');
    return { id, number, name, ...order, lines, missing, listed, already: mine.some((line) => line.sap_at) };
  }).filter((order) => !plant || file === 'other' || order.plant === plant || !order.plant);
  const wanted = orders.filter((order) => order.listed);
  return {
    ready: wanted.filter((order) => !order.missing.length),
    incomplete: wanted.filter((order) => order.missing.length).map(({ number, name, missing }) => ({ number, name, missing })),
    already: orders.filter((order) => order.already).length,
  };
}

/** Notes which lines are going in a file, and returns only those that nobody else has just taken. */
export async function claimForSap(db, ready, { file = 'focused', again }) {
  if (!ready.length) return [];
  const stamp = `${new Date().toISOString()} ${randomUUID()}`;
  const orderIds = JSON.stringify(ready.map((order) => order.id));
  const inOrders = 'order_id IN (SELECT value FROM json_each(?))';
  await db.batch([
    {
      sql: `UPDATE order_items SET sap_at = ?, sap_to = ? WHERE id IN (SELECT value FROM json_each(?)) ${again ? '' : `AND sap_at = ''`}`,
      args: [stamp, file, JSON.stringify(ready.flatMap((order) => order.lines.map((line) => line.item)))],
    },
    { sql: `UPDATE orders SET sap_at = ? WHERE id IN (SELECT order_id FROM order_items WHERE ${inOrders} AND sap_at = ?)`, args: [stamp, orderIds, stamp] },
  ]);
  const mine = new Set((await db.all(`SELECT id FROM order_items WHERE ${inOrders} AND sap_at = ?`, [orderIds, stamp])).map(({ id }) => id));
  return ready.map((order) => ({ ...order, lines: order.lines.filter((line) => mine.has(line.item)) })).filter((order) => order.lines.length);
}

/** SAP's upload sheet, with one row for each product of each order. */
export function sapFile(orders, values, file = 'focused') {
  const nilgiris = (theirs, ours) => (file === 'other' && theirs) || ours;
  const channel = nilgiris(values.nilgirisChannel, values.sapChannel);
  const start = [nilgiris(values.nilgirisDocType, values.sapDocType), nilgiris(values.nilgirisSalesOrg, values.sapSalesOrg), channel,
    nilgiris(values.nilgirisDivision, values.sapDivision)];
  return toXlsx([HEADINGS, ...orders.flatMap((order) => {
    // A chain's own PO number goes to SAP as it is, and so does the SFA order number if Settings says so.
    const own = order.source === 'sfa' && values.sapSfaPo !== 'reference' ? '' : order.reference;
    const po = own || fill(values.sapPo, { customer: order.customer_code, day: excelDay(order.day), channel, number: order.number })
      // A shop's second order of the day needs a PO number of its own, unless the wording already makes one.
      + (order.turn > 1 && !values.sapPo.includes('{number}') ? `-${order.turn}` : '');
    const words = fill(values.sapText, { so: order.so_name, reference: order.reference, expiry: order.po_expiry, number: order.number });
    return order.lines.map((line) => [...start, code(order.sold_to || order.customer_code), code(order.customer_code), po, { day: order.day },
      code(line.article), values.sapDescription, line.qty, order.plant, words]);
  })]);
}
