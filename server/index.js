import { createApp } from './app.js';
import { ERRORS } from '../public/js/errors.js';
import { databaseProblem, openDb } from './db.js';
import { createMailer } from './email.js';
import { openSettings } from './settings.js';

// Only what's needed to find the database comes from outside it. Everything else is on the Settings page.
const { DATABASE_URL, DATABASE_AUTH_TOKEN, PORT } = process.env;
const port = Number(PORT || 3000);

/**
 * Opens the database, waiting up to two minutes for one that isn't answering yet. The portal only
 * starts listening after this, so a hosting service keeps the old version running if a new one can't start.
 */
async function connect() {
  const giveUp = Date.now() + 2 * 60_000;
  for (let wait = 1000; ; wait = Math.min(wait * 2, 15_000)) {
    try {
      return await openDb({ url: DATABASE_URL || 'file:data/orders.db', authToken: DATABASE_AUTH_TOKEN });
    } catch (error) {
      const code = databaseProblem(error);
      if (!code) throw error;
      const [, meaning, fix] = ERRORS[code];
      console.error(`${code}: ${meaning} ${fix}\n(${error.message})`);
      // A wrong address or key stays wrong, so waiting won't help.
      if (code !== 'SYS-02' || Date.now() > giveUp) process.exit(1);
      await new Promise((resolve) => { setTimeout(resolve, wait); });
    }
  }
}

const db = await connect();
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
