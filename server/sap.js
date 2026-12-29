import { excelDay, toXlsx } from './xlsx.js';
import { fill } from './settings.js';

/** The headings of SAP's upload sheet, spelt and spaced exactly as in the sheet the SAP team uses. */
const HEADINGS = ['Doc Type', 'Sales. Org', 'Dist. Channel', 'Division', 'Sold to Party', 'Ship to Party ', 'PO Number', 'Date',
  'Article', 'Discription', 'Qty', 'Plant ', 'Text'];

/** Codes made of digits are numbers in SAP's sheet. One that starts with 0, or is too long for Excel, stays text. */
const code = (value) => (/^[1-9]\d{0,14}$/.test(value) ? Number(value) : value);

const MISSING = { customer_code: 'ship-to party', plant: 'plant' };

/**
 * The orders for one delivery day that SAP can take. The rest are listed with what they lack, because
 * SAP would refuse them. `again` includes orders that are already in an earlier file.
 */
export async function sapOrders(db, values, { date, plant, again }) {
  const day = values.sapDate === 'delivery' ? 'delivery_date' : 'order_date';
  // An order placed before its codes were known uses the ones added since.
  const rows = await db.all(
    `SELECT o.id, o.number, o.retailer_name, o.sap_at, o.${day} AS day,
            COALESCE(NULLIF(o.customer_code, ''), r.customer_code, '') AS customer_code,
            COALESCE(NULLIF(o.sold_to, ''), r.sold_to, '') AS sold_to,
            COALESCE(NULLIF(o.plant, ''), r.plant, '') AS plant,
            (SELECT COUNT(*) FROM orders e WHERE e.retailer_id = o.retailer_id AND e.${day} = o.${day} AND e.id <= o.id) AS turn,
            i.name AS product, i.qty, COALESCE(NULLIF(i.sap_sku, ''), p.sap_sku, '') AS article
     FROM orders o JOIN order_items i ON i.order_id = o.id
     LEFT JOIN retailers r ON r.id = o.retailer_id LEFT JOIN products p ON p.id = i.product_id
     WHERE o.delivery_date = ? AND o.status != 'cancelled' ORDER BY o.id, i.id`, [date]);
  const orders = [...Map.groupBy(rows, (row) => row.id).values()].map((lines) => {
    const [{ id, number, retailer_name: name, ...order }] = lines;
    const lacking = lines.filter((line) => !line.article).map((line) => line.product);
    return { id, number, name, ...order, lines, missing: [
      ...Object.keys(MISSING).filter((key) => !order[key]).map((key) => MISSING[key]),
      ...(lacking.length ? [`SAP SKU ID for ${lacking.slice(0, 3).join(', ')}${lacking.length > 3 ? ` and ${lacking.length - 3} more` : ''}`] : []),
    ] };
  }).filter((order) => !plant || order.plant === plant || !order.plant);
  const wanted = orders.filter((order) => again || !order.sap_at);
  return {
    ready: wanted.filter((order) => !order.missing.length),
    incomplete: wanted.filter((order) => order.missing.length).map(({ number, name, missing }) => ({ number, name, missing })),
    already: orders.filter((order) => order.sap_at).length,
  };
}

/** SAP's upload sheet, with one row for each product of each order. */
export function sapFile(orders, values) {
  return toXlsx([HEADINGS, ...orders.flatMap((order) => {
    const po = fill(values.sapPo, { customer: order.customer_code, day: excelDay(order.day), channel: values.sapChannel, number: order.number })
      // A shop's second order of the day needs a PO number of its own, unless the wording already makes one.
      + (order.turn > 1 && !values.sapPo.includes('{number}') ? `-${order.turn}` : '');
    return order.lines.map((line) => [values.sapDocType, values.sapSalesOrg, values.sapChannel, values.sapDivision,
      code(order.sold_to || order.customer_code), code(order.customer_code), po, { day: order.day }, code(line.article),
      values.sapDescription, line.qty, order.plant, values.sapText]);
  })]);
}
