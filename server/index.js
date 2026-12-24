import { createApp } from './app.js';
import { openDb } from './db.js';
import { createMailer } from './email.js';
import { openSettings } from './settings.js';

// Only what's needed to find the database comes from outside it. Everything else is on the Settings page.
const { DATABASE_URL, DATABASE_AUTH_TOKEN, PORT } = process.env;
const port = Number(PORT || 3000);

const db = await openDb({ url: DATABASE_URL || 'file:data/orders.db', authToken: DATABASE_AUTH_TOKEN });
const settings = await openSettings(db);
const mailer = createMailer({ db, settings });
const app = createApp({ db, mailer, settings });

const server = app.listen(port, (error) => {
  if (error) throw error;
  console.log(`Retailers: http://localhost:${port}\nAdmin: http://localhost:${port}/admin`);
});

const retry = () => mailer.retryDue().catch((error) => console.error('Email retry error:', error));
retry();
const timer = setInterval(retry, 60_000);

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    clearInterval(timer);
    server.close(() => { db.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 8000).unref();
  });
}
