import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

const PAGES = { 'index.html': '/', 'admin.html': '/admin' };

/**
 * The script that keeps a copy of the portal's own files in the browser (public/sw.js), told which
 * files there are. Its version changes whenever one of them does, so browsers fetch the new ones.
 */
export function offlineWorker(folder) {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath}/${entry.name}`.replaceAll('\\', '/').slice(folder.replaceAll('\\', '/').length).replace(/^\/+/, ''))
    .filter((name) => name !== 'sw.js' && !name.endsWith('.txt')).sort();
  const contents = createHash('sha256');
  for (const name of [...files, 'sw.js']) contents.update(name).update(readFileSync(`${folder}${name}`));
  return `const VERSION = '${contents.digest('hex').slice(0, 12)}';
const FILES = ${JSON.stringify(files.map((name) => PAGES[name] ?? `/${name}`))};
${readFileSync(`${folder}sw.js`, 'utf8')}`;
}
