import { ApiError } from './api.js';
import { decodeText, isOldExcel, isXlsx } from './decode.js';

const LARGEST = 900_000; // The server takes up to 1 MB, and the text grows a little on the way.

/** Reads a list saved from a spreadsheet, whichever way it was saved. `file` is a File or Blob. */
export async function readList(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (isXlsx(bytes) || isOldExcel(bytes)) {
    throw new ApiError('IMP-11', 'That’s an Excel workbook. In Excel, choose File, Save As, CSV UTF-8, then choose that file here. Or copy the rows and paste them above.');
  }
  if (bytes.length > LARGEST) throw new ApiError('IMP-12', 'That file is too big. Split the list and import it in parts.');
  const text = decodeText(bytes);
  if (text === null) throw new ApiError('IMP-12', 'That file isn’t a list. Choose a CSV file, or paste the rows above.');
  if (!text.trim()) throw new ApiError('IMP-12', 'That file is empty. Choose another one, or paste the rows above.');
  return text;
}
