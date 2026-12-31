import { crc32, deflateRawSync } from 'node:zlib';

/** Days since the start of Excel's calendar, which is how it keeps dates. */
export const excelDay = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000) + 25_569;

/** A zip file, which is what an .xlsx is. */
function zip(files) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0); // Version needed
    about.writeUInt16LE(8, 4); // Deflate
    about.writeUInt16LE(0x21, 8); // 1 January 1980, because a real date would make equal files differ
    about.writeUInt32LE(crc32(data), 10);
    about.writeUInt32LE(packed.length, 14);
    about.writeUInt32LE(data.length, 18);
    about.writeUInt16LE(name.length, 22);
    const entry = Buffer.alloc(16);
    entry.writeUInt32LE(at, 12);
    list.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), about, entry.subarray(2), Buffer.from(name));
    const piece = [Buffer.from('PK\x03\x04', 'latin1'), about, Buffer.from(name), packed];
    parts.push(...piece);
    at += piece.reduce((sum, part) => sum + part.length, 0);
  }
  const index = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, index, end]);
}

const escape = (value) => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
  .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const letter = (index) => String.fromCharCode(65 + index); // Up to 26 columns.
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE = 'http://schemas.openxmlformats.org/package/2006';

/** The looks a cell or a column can have, in the order of cellXfs below. */
const STYLES = ['plain', 'date', 'needed', 'optional', 'text', 'day', 'whole', 'title', 'wrap', 'bold'];
const style = (name) => ` s="${STYLES.indexOf(name)}"`;
const font = (about) => `<font>${about}<name val="Calibri"/></font>`;
const fill = (color) => `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`;
const look = (format, fontId, fillId, align = '') => `<xf numFmtId="${format}" fontId="${fontId}" fillId="${fillId}" borderId="0" xfId="0"${format ? ' applyNumberFormat="1"' : ''}${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}${align ? ` applyAlignment="1"><alignment ${align}/></xf>` : '/>'}`;
const LOOKS = [
  look(0, 0, 0), look(164, 0, 0), // Plain, and SAP's 31.01.2026
  look(0, 1, 2, 'vertical="center" wrapText="1"'), look(0, 2, 3, 'vertical="center" wrapText="1"'), // Headings, in the kit's greens
  look(49, 0, 0), look(165, 0, 0, 'horizontal="left"'), look(1, 0, 0), // Text, 31-Jan-2026, and a whole number
  look(0, 3, 0), look(0, 0, 0, 'vertical="top" wrapText="1"'), look(0, 2, 0, 'vertical="top"'),
];
const STYLESHEET = `${HEAD}<styleSheet xmlns="${MAIN}"><numFmts count="2"><numFmt numFmtId="164" formatCode="dd\\.mm\\.yyyy"/><numFmt numFmtId="165" formatCode="dd\\-mmm\\-yyyy"/></numFmts>`
  + `<fonts count="4">${font('<sz val="11"/>')}${font('<b/><sz val="11"/><color rgb="FFFFFFFF"/>')}${font('<b/><sz val="11"/><color rgb="FF282828"/>')}${font('<b/><sz val="15"/><color rgb="FF282828"/>')}</fonts>`
  + `<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fill('4C8228')}${fill('E0F0CC')}</fills>`
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + `<cellXfs count="${LOOKS.length}">${LOOKS.join('')}</cellXfs>`
  + '<dxfs count="1"><dxf><font><color rgb="FFB3261E"/></font><fill><patternFill><bgColor rgb="FFFDECEA"/></patternFill></fill></dxf></dxfs></styleSheet>';

/**
 * An Excel workbook. Text stays text, so 00 keeps both zeros. A cell of { day: '2026-01-31' } is a
 * date, and { value, style } has one of the looks above. Each sheet has a name, rows, and its
 * columns' widths and looks. It can also freeze its first row, and have `rules`:
 * - { column, list } offers a list of choices, { column, day } wants a date, and { column, most } a whole number up to that
 * - { column, known } turns red what isn't in a list
 * Lists are `names`, each a range such as Stores!$A$2:$A$9.
 */
export function toWorkbook(sheets, names = {}) {
  const LAST = 5001; // How far down the rules go.
  const cell = (value, row, column) => {
    const ref = `r="${letter(column)}${row + 1}"`;
    if (value?.style) return cell(value.value, row, column).replace(ref, `${ref}${style(value.style)}`);
    if (typeof value === 'number') return `<c ${ref}><v>${value}</v></c>`;
    if (value?.day) return `<c ${ref}${style(value.look ?? 'date')}><v>${excelDay(value.day)}</v></c>`;
    return `<c ${ref} t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>`;
  };
  const rule = ({ column, list, day, most }) => {
    const [kind, title, message, formulas] = list ? ['type="list"', '', '', `<formula1>${list}</formula1>`]
      : day ? ['type="date" operator="greaterThan"', 'Not a date', 'Type the day, month and year, such as 31-Jan-2027.', '<formula1>43831</formula1>']
      : ['type="whole" operator="between"', 'Not a quantity', `Type a whole number from 1 to ${most}.`, `<formula1>1</formula1><formula2>${most}</formula2>`];
    return `<dataValidation ${kind} allowBlank="1"${title && ` showErrorMessage="1" errorTitle="${title}" error="${message}"`} sqref="${letter(column)}2:${letter(column)}${LAST}">${formulas}</dataValidation>`;
  };
  const sheetXml = ({ rows, columns, freeze, rules = [] }, index) => {
    const checks = rules.filter(({ known }) => !known);
    const last = letter(columns.length - 1);
    return `${HEAD}<worksheet xmlns="${MAIN}">`
      + (freeze ? `<sheetViews><sheetView${index ? '' : ' tabSelected="1"'} workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>` : '')
      + `<cols>${columns.map(({ width, look: name }, at) => `<col min="${at + 1}" max="${at + 1}" width="${width}"${name ? ` style="${STYLES.indexOf(name)}"` : ''} customWidth="1"/>`).join('')}</cols>`
      + `<sheetData>${rows.map((row, at) => `<row r="${at + 1}"${freeze && !at ? ' ht="24" customHeight="1"' : ''}>${row.map((value, column) => cell(value, at, column)).join('')}</row>`).join('')}</sheetData>`
      + rules.filter(({ known }) => known).map(({ column, known }, at) => `<conditionalFormatting sqref="${letter(column)}2:${letter(column)}${LAST}"><cfRule type="expression" dxfId="0" priority="${at + 1}"><formula>AND($${letter(column)}2&lt;&gt;"",COUNTIF(${known},$${letter(column)}2)=0)</formula></cfRule></conditionalFormatting>`).join('')
      + (checks.length ? `<dataValidations count="${checks.length}">${checks.map(rule).join('')}</dataValidations>` : '')
      + (columns.some(({ look: name }) => name === 'text') ? `<ignoredErrors><ignoredError sqref="A1:${last}${LAST}" numberStoredAsText="1"/></ignoredErrors>` : '')
      + '</worksheet>';
  };
  const type = (part, kind) => `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${kind}+xml"/>`;
  const each = (make) => sheets.map((sheet, index) => make(sheet, index + 1)).join('');
  const defined = Object.entries(names).map(([name, range]) => `<definedName name="${name}">${range}</definedName>`).join('');
  return zip([
    ['[Content_Types].xml', `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${type('/xl/workbook.xml', 'sheet.main')}${each((_, n) => type(`/xl/worksheets/sheet${n}.xml`, 'worksheet'))}${type('/xl/styles.xml', 'styles')}</Types>`],
    ['_rels/.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets>${each(({ name }, n) => `<sheet name="${escape(name)}" sheetId="${n}" r:id="rId${n}"/>`)}</sheets>${defined && `<definedNames>${defined}</definedNames>`}</workbook>`],
    ['xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${each((_, n) => `<Relationship Id="rId${n}" Type="${REL}/worksheet" Target="worksheets/sheet${n}.xml"/>`)}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', STYLESHEET],
    ...sheets.map((sheet, index) => [`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet, index)]),
  ]);
}

/** A workbook with one plain sheet. */
export const toXlsx = (rows, name = 'Sheet1') => toWorkbook([{ name, rows, columns: rows[0].map(() => ({ width: 16 })) }]);
