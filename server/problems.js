import { randomPassword } from '../public/js/password.js';

const DAY = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 30;
const KEEP_ROWS = 500;

const clip = (value, max) => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').slice(0, max);

/**
 * Things that went wrong and weren't the visitor's doing. Each gets a short reference, which the
 * visitor sees and the admin can look up on the Help page.
 */
export function createProblems({ db, log = console }) {
  // The database is often what broke, so what can't be saved yet waits here.
  const unsaved = [];

  const save = (problem) => db.batch([
    { sql: 'INSERT INTO problems (ref, code, place, who, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)', args: problem },
    {
      sql: `DELETE FROM problems WHERE created_at < ? OR id <= (SELECT MAX(id) FROM problems) - ${KEEP_ROWS}`,
      args: [new Date(Date.now() - KEEP_DAYS * DAY).toISOString()],
    },
  ]).catch((error) => {
    if (unsaved.length < 50) unsaved.push(problem);
    log.error(`Problem ${problem[0]} couldn’t be saved yet: ${error?.message ?? error}`);
  });

  return {
    /** Returns the reference at once, and saves the problem in the background. */
    record({ code, place = '', who = '', detail = '' }) {
      const ref = randomPassword(6).toUpperCase();
      save([ref, clip(code, 10), clip(place, 200), clip(who, 200), clip(detail, 1500), new Date().toISOString()]);
      return ref;
    },

    async list() {
      await Promise.all(unsaved.splice(0).map(save));
      return db.all('SELECT ref, code, place, who, detail, created_at FROM problems ORDER BY created_at DESC LIMIT 50');
    },
  };
}
