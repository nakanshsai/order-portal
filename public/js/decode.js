/**
 * The text in a list saved from a spreadsheet, whichever way it was saved, or null if it isn't text.
 * `bytes` is a Uint8Array. The server and the pages both use this.
 */
export function decodeText(bytes) {
  const starts = (...first) => first.every((byte, index) => bytes[index] === byte);
  const decode = (encoding, options) => new TextDecoder(encoding, options).decode(bytes);
  let text;
  if (starts(0xff, 0xfe)) text = decode('utf-16le');
  else if (starts(0xfe, 0xff)) text = decode('utf-16be');
  else {
    // Excel's plain "CSV" uses the older Windows letters, which aren't valid UTF-8.
    try { text = decode('utf-8', { fatal: true }); } catch { text = decode('windows-1252'); }
  }
  return text.includes('\u0000') ? null : text;
}

const starts = (bytes, ...first) => first.every((byte, index) => bytes[index] === byte);
/** A workbook from today's Excel (.xlsx). */
export const isXlsx = (bytes) => starts(bytes, 0x50, 0x4b);
/** A workbook from Excel 2003 or older (.xls), or one with a password. */
export const isOldExcel = (bytes) => starts(bytes, 0xd0, 0xcf, 0x11, 0xe0);
