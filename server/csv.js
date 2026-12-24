/** Parses CSV, or cells pasted from Excel or Google Sheets (which arrive tab-separated). */
export function parseTable(input) {
  const source = input.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const firstLine = source.split('\n', 1)[0];
  const delimiter = ['\t', ';', ','].find((d) => firstLine.includes(d)) ?? ',';

  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (source[i + 1] === '"') { cell += '"'; i += 1; }
      else quoted = false;
    } else if (char === '"' && cell === '') quoted = true;
    else if (char === delimiter) { row.push(cell.trim()); cell = ''; }
    else if (char === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
    else cell += char;
  }
  row.push(cell.trim());
  rows.push(row);
  return rows;
}

function csvCell(value) {
  if (typeof value === 'number') return String(value);
  // A leading = + - @ would run as a formula when the file is opened in Excel.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export const toCsv = (rows) => `\ufeff${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
