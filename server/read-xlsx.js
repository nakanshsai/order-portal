import { inflateRawSync } from 'node:zlib';
import { HttpError } from './http.js';

const LARGEST = 60_000_000; // Bytes once unpacked, so a small file can't fill the server's memory.
const COLUMNS = 256;

/** Reads the files inside a zip, which is what an .xlsx is. Returns a function that gives one's text by name. */
function unzip(bytes) {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The list of files is at the end, before a comment of up to 65,535 bytes.
  let end = zip.length - 22;
  while (end >= 0 && end > zip.length - 65_558 && zip.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw new RangeError('This zip has no list of files.');
  const files = new Map();
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left -= 1) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new RangeError('This zip’s list of files is damaged.');
    const length = zip.readUInt16LE(at + 28);
    files.set(zip.toString('utf8', at + 46, at + 46 + length), {
      packed: zip.readUInt16LE(at + 10) !== 0, size: zip.readUInt32LE(at + 20), start: zip.readUInt32LE(at + 42),
    });
    at += 46 + length + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  let room = LARGEST;
  return (name) => {
    const file = files.get(name);
    if (!file) return '';
    const start = file.start + 30 + zip.readUInt16LE(file.start + 26) + zip.readUInt16LE(file.start + 28);
    const part = zip.subarray(start, start + file.size);
    const content = file.packed ? inflateRawSync(part, { maxOutputLength: Math.max(room, 1) }) : part;
    room -= content.length;
    return content.toString('utf8');
  };
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
const plain = (text) => (text.includes('&') ? text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(\w+));/gi, (whole, hex, number, name) => {
  if (name) return NAMED[name] ?? whole;
  const point = hex ? parseInt(hex, 16) : Number(number);
  return point <= 0x10ffff ? String.fromCodePoint(point) : '';
}) : text);

/** Every tag in some XML, with the text right after it. Prefixes such as x: are left off the names. */
function* tags(xml) {
  for (let at = xml.indexOf('<'); at >= 0;) {
    const end = xml.indexOf('>', at);
    if (end < 0) return;
    const next = xml.indexOf('<', end);
    const opens = xml[at + 1] !== '/';
    const inside = xml.slice(at + (opens ? 1 : 2), end);
    const space = inside.search(/[\s/]/);
    const name = space < 0 ? inside : inside.slice(0, space);
    yield { name: name.slice(name.indexOf(':') + 1), about: space < 0 ? '' : inside.slice(space), text: xml.slice(end + 1, next < 0 ? undefined : next), opens, empty: inside.endsWith('/') };
    at = next;
  }
}
const patterns = new Map();
const attribute = (about, name) => {
  if (!patterns.has(name)) patterns.set(name, new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  const found = patterns.get(name).exec(about);
  return found ? plain(found[1] ?? found[2]) : '';
};

/** AB12 is in column 27, counting from 0. */
function columnOf(ref) {
  let column = 0;
  for (const letter of /^[A-Z]*/.exec(ref)[0]) column = column * 26 + letter.charCodeAt(0) - 64;
  return column - 1;
}

/** Which of the workbook's cell styles show a number as a date. */
function dateStyles(xml) {
  const formats = new Map();
  const styles = [];
  let inside = false;
  for (const { name, about, opens } of tags(xml)) {
    if (name === 'numFmt' && opens) formats.set(attribute(about, 'numFmtId'), attribute(about, 'formatCode'));
    else if (name === 'cellXfs') inside = opens;
    else if (name === 'xf' && opens && inside) {
      const id = attribute(about, 'numFmtId');
      const format = (formats.get(id) ?? '').replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
      const number = Number(id);
      styles.push((number >= 14 && number <= 17) || number === 22 || (number >= 27 && number <= 36) || (number >= 50 && number <= 58) || /[dy]/i.test(format));
    }
  }
  return styles;
}

function sharedTexts(xml) {
  const texts = [];
  let sounds = false; // How a word is read aloud, in some Asian files. Not part of the text.
  for (const { name, text, opens } of tags(xml)) {
    if (name === 'si' && opens) texts.push('');
    else if (name === 'rPh') sounds = opens;
    else if (name === 't' && opens && !sounds) texts[texts.length - 1] += plain(text);
  }
  return texts;
}

function readRows(xml, { texts, dates, from1904 }) {
  const rows = [];
  let row;
  let cell;
  let at = 0;
  let next = 0; // Where a cell goes that doesn't say, which some programs leave out.
  const finish = ({ type, style, value }) => {
    if (type === 's') return texts[Number(value)] ?? '';
    if (type === 'e') return '';
    const number = Number(value);
    if (type === 'str' || type === 'inlineStr' || type === 'd' || !value || !Number.isFinite(number)) return plain(value);
    if (type === 'b') return number ? 'Yes' : 'No';
    if (dates[style] && number >= 1 && number < 2_958_466) {
      return new Date((Math.floor(number) - 25_569 + (from1904 ? 1462 : 0)) * 86_400_000).toISOString().slice(0, 10);
    }
    // Excel writes long codes as 1.23E+15. All their digits are still there.
    return Number.isSafeInteger(number) ? number.toFixed(0) : String(number);
  };
  for (const { name, about, text, opens, empty } of tags(xml)) {
    if (name === 'row' && opens) {
      at = Number(attribute(about, 'r')) || at + 1;
      row = { at, cells: [] };
      next = 0;
    } else if (name === 'c' && row) {
      if (opens) {
        const ref = attribute(about, 'r');
        cell = { column: ref ? columnOf(ref) : next, type: attribute(about, 't'), style: Number(attribute(about, 's')) || 0, value: '' };
      }
      if ((!opens || empty) && cell) {
        next = cell.column + 1;
        const value = finish(cell).trim();
        if (value && cell.column >= 0 && cell.column < COLUMNS) {
          if (!row.cells.length) rows.push(row); // Some sheets have a million empty rows, only for their borders.
          row.cells[cell.column] = value;
        }
        cell = null;
      }
    } else if (cell && opens && (name === 'v' || name === 't')) cell.value += text;
    else if (name === 'sheetData' && !opens) break;
  }
  for (const line of rows) line.cells = Array.from(line.cells, (value) => value ?? '');
  return rows;
}

/**
 * The sheets of an .xlsx workbook, each with its rows: { at: 5, cells: ['CAKE', '12'] }, where `at` is
 * the row's number in Excel. Dates become 2026-01-31. Hidden sheets are named, but not read.
 */
export function readXlsx(bytes) {
  try {
    const file = unzip(bytes);
    const links = new Map();
    for (const { name, about } of tags(file('xl/_rels/workbook.xml.rels'))) {
      const target = attribute(about, 'Target');
      if (name === 'Relationship') links.set(attribute(about, 'Id'), target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    }
    const sheets = [];
    let from1904 = false;
    for (const { name, about, opens } of tags(file('xl/workbook.xml'))) {
      if (name === 'workbookPr' && opens) from1904 = ['1', 'true'].includes(attribute(about, 'date1904'));
      if (name === 'sheet' && opens) sheets.push({ name: attribute(about, 'name'), path: links.get(attribute(about, '\\w+:id')), hidden: /hidden/i.test(attribute(about, 'state')) });
    }
    if (!sheets.length) throw new RangeError('This workbook has no sheets.');
    const about = { texts: sharedTexts(file('xl/sharedStrings.xml')), dates: dateStyles(file('xl/styles.xml')), from1904 };
    return sheets.map(({ name, path, hidden }) => ({ name, hidden, rows: hidden ? [] : readRows(file(path), about) }));
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') throw new HttpError('UPL-04', 'That file is too big. Upload fewer days or orders at a time.');
    if (error instanceof RangeError || error.code?.startsWith?.('Z_') || error.code === 'ERR_OUT_OF_RANGE') {
      throw new HttpError('UPL-01', 'That file can’t be read. Open it in Excel, save it again as .xlsx, and upload that.');
    }
    throw error;
  }
}
