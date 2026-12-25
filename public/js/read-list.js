import { ApiError } from './api.js';

const LARGEST = 900_000; // The server takes up to 1 MB, and the text grows a little on the way.

/** Reads a list saved from a spreadsheet, whichever way it was saved. `file` is a File or Blob. */
export async function readList(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const starts = (...first) => first.every((byte, index) => bytes[index] === byte);
  if (starts(0x50, 0x4b) || starts(0xd0, 0xcf, 0x11, 0xe0)) { // .xlsx and .xls
    throw new ApiError('IMP-11', 'That’s an Excel workbook. In Excel, choose File, Save As, CSV UTF-8, then choose that file here. Or copy the rows and paste them above.');
  }
  if (bytes.length > LARGEST) throw new ApiError('IMP-12', 'That file is too big. Split the list and import it in parts.');
  const decode = (encoding, options) => new TextDecoder(encoding, options).decode(bytes);
  let text;
  if (starts(0xff, 0xfe)) text = decode('utf-16le');
  else if (starts(0xfe, 0xff)) text = decode('utf-16be');
  else {
    // Excel's plain "CSV" uses the older Windows letters, which aren't valid UTF-8.
    try { text = decode('utf-8', { fatal: true }); } catch { text = decode('windows-1252'); }
  }
  if (text.includes('\u0000')) throw new ApiError('IMP-12', 'That file isn’t a list. Choose a CSV file, or paste the rows above.');
  if (!text.trim()) throw new ApiError('IMP-12', 'That file is empty. Choose another one, or paste the rows above.');
  return text;
}
