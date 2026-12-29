// For a forgotten admin password. Clears it, so the next visit to /admin asks for a new one.
import { openDb } from '../server/db.js';

const { DATABASE_URL, DATABASE_AUTH_TOKEN } = process.env;
const db = await openDb({ url: DATABASE_URL || 'file:data/orders.db', authToken: DATABASE_AUTH_TOKEN });
await db.batch([
  { sql: `DELETE FROM settings WHERE key = 'adminPassword'`, args: [] },
  { sql: `DELETE FROM sessions WHERE role = 'admin' OR staff_id = 0`, args: [] },
]);
db.close();
console.log('The admin password is cleared. Open /admin to choose a new one.');
