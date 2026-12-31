import { toWorkbook, toXlsx } from './xlsx.js';

/** The sheet that explains the others. Its example is never read as an order. */
export const GUIDE = 'How to fill';
/** The sheets that only list what can be chosen. */
export const LISTS = ['Stores', 'Products'];

const bold = (value) => ({ value, style: 'bold' });
const wrap = (value) => ({ value, style: 'wrap' });
const needed = (value) => ({ value, style: 'needed' });
const optional = (value) => ({ value, style: 'optional' });
const day = (value) => ({ day: value, look: 'day' });

/** The chain outlet columns: heading, whether it's needed, width, look, and what to type. */
const CHAIN = [
  ['PO number', needed, 18, 'text', 'The chain’s own PO number. SAP gets it as the PO number.'],
  ['PO date', optional, 14, 'day', 'The day on the PO. Left empty, it’s the day you upload.'],
  ['PO expiry date', needed, 16, 'day', 'The last day the chain takes delivery. You’re warned if it’s before the delivery day.'],
  ['SO name', optional, 20, 'text', 'The sales officer. Left empty, it comes from the Store and SO list in the portal.'],
  ['Store code', needed, 14, 'text', 'The outlet’s SAP ship-to party, from the Stores sheet. If you don’t have it, choose the store name instead.'],
  ['Store name', optional, 32, 'text', 'Only needed when there’s no store code.'],
  ['SKU code', needed, 14, 'text', 'The SAP SKU ID, from the Products sheet. If you don’t have it, choose the product instead.'],
  ['Product', optional, 42, 'text', 'Only needed when there’s no SKU code.'],
  ['Quantity', needed, 11, 'whole', 'A whole number, in the unit shown on the Products sheet.'],
  ['Remarks', optional, 30, 'text', 'Anything the warehouse should know about this PO.'],
];
const at = (heading) => CHAIN.findIndex(([name]) => name === heading);

/** A made-up example: two POs, the first with two products. */
const EXAMPLE = [
  ['PO-1001', day('2027-01-04'), day('2027-01-11'), 'Asha', '900001', 'Example Mart, Main Road', '800001', 'Example Cake 200g', 24, 'Deliver before noon'],
  ['PO-1001', day('2027-01-04'), day('2027-01-11'), 'Asha', '900001', 'Example Mart, Main Road', '800002', 'Example Biscuit 100g', 48, ''],
  ['PO-1002', day('2027-01-04'), day('2027-01-12'), '', '900002', 'Example Mart, Lake View', '800001', 'Example Cake 200g', 12, ''],
];

/** The bulk sheet for chain outlet orders, with the stores, SO names and products that are in the portal to choose from. */
export function chainTemplate({ stores, sos, products, maxQuantity }) {
  const guide = [
    [{ value: 'Chain outlet orders', style: 'title' }],
    [],
    ['1. Fill in the Orders sheet, with one row for each product. One sheet can hold many POs for many outlets.'],
    ['2. Fill in the dark green columns for every PO. The light green ones can be left empty.'],
    ['3. If a PO has several products, repeat its PO number and store on each row, or type them on its first row only.'],
    ['4. A store or SKU code that turns red isn’t in the portal yet. Check it, or add it under Retailers or Products.'],
    ['5. In the admin area choose Upload, then Chain outlet orders. Everything is checked before it’s saved, and orders are numbered in the order of this sheet.'],
    [],
    [needed('Column'), needed('Fill it in'), needed('What to type')],
    ...CHAIN.map(([name, how, , , about]) => [bold(name), wrap(how === needed ? 'Always' : 'If you like'), about]),
    [],
    [bold('Example')],
    CHAIN.map(([name, how]) => how(name)),
    ...EXAMPLE,
  ];
  const sheets = [
    {
      name: 'Orders', freeze: true, rows: [CHAIN.map(([name, how]) => how(name))], columns: CHAIN.map(([, , width, look]) => ({ width, look })),
      rules: [
        { column: at('PO date'), day: true }, { column: at('PO expiry date'), day: true }, { column: at('Quantity'), most: maxQuantity },
        ...(sos.length ? [{ column: at('SO name'), list: 'SoNames' }] : []),
        ...(stores.length ? [{ column: at('Store name'), list: 'StoreNames' }, { column: at('Store code'), known: 'StoreCodes' }] : []),
        ...(products.length ? [{ column: at('Product'), list: 'ProductNames' }, { column: at('SKU code'), known: 'SkuCodes' }] : []),
      ],
    },
    { name: GUIDE, rows: guide, columns: CHAIN.map(([, , width]) => ({ width })) },
    {
      name: LISTS[0], freeze: true, columns: [{ width: 14, look: 'text' }, { width: 42, look: 'text' }, { width: 22, look: 'text' }, { width: 4 }, { width: 22, look: 'text' }],
      rows: [[needed('Store code'), needed('Store name'), needed('SO name'), '', needed('All SO names')],
        ...Array.from({ length: Math.max(stores.length, sos.length) }, (_, index) => {
          const store = stores[index];
          return [store?.customer_code ?? '', store?.name ?? '', store?.so_name ?? '', '', sos[index] ?? ''];
        })],
    },
    {
      name: LISTS[1], freeze: true, columns: [{ width: 14, look: 'text' }, { width: 46, look: 'text' }, { width: 24, look: 'text' }, { width: 14, look: 'text' }, { width: 10 }, { width: 10, look: 'text' }],
      rows: [['SKU code', 'Product', 'MC', 'Pack size', 'MRP', 'Unit'].map(needed), ...products.map((p) => [p.sap_sku || p.sku, p.name, p.category, p.pack_size, p.mrp ?? '', p.unit])],
    },
  ];
  const range = (sheet, column, count) => `${sheet}!$${column}$2:$${column}$${count + 1}`;
  return toWorkbook(sheets, {
    ...(products.length ? { ProductNames: range(LISTS[1], 'B', products.length), SkuCodes: range(LISTS[1], 'A', products.length) } : {}),
    ...(sos.length ? { SoNames: range(LISTS[0], 'E', sos.length) } : {}),
    ...(stores.length ? { StoreCodes: range(LISTS[0], 'A', stores.length), StoreNames: range(LISTS[0], 'B', stores.length) } : {}),
  });
}

/** One franchise store's order sheet: every product, with an empty quantity. */
export const storeTemplate = ({ products }) => toXlsx([['SKU code', 'Product', 'Pack size', 'Quantity'], ...products.map((p) => [p.sap_sku || p.sku, p.name, p.pack_size, ''])], 'Orders');
