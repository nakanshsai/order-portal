import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { randomPassword } from '../public/js/password.js';
import { HttpError } from './http.js';

const scryptAsync = promisify(scrypt);
const DAY = 24 * 60 * 60 * 1000;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 32);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

async function passwordMatches(password, stored) {
  const [salt, key] = stored.split(':');
  const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(actual, Buffer.from(key, 'hex'));
}

const sha256 = (value) => createHash('sha256').update(value).digest();

function readCookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return '';
}

/** Blocks a key after too many failures. Kept in memory: a restart clears it. */
export function failureLimiter({ max, windowMs }) {
  const seen = new Map();
  const live = (key) => {
    const entry = seen.get(key);
    if (entry && entry.until <= Date.now()) seen.delete(key);
    return seen.get(key);
  };
  return {
    check(key) {
      const entry = live(key);
      if (entry?.count >= max) {
        const left = Math.ceil((entry.until - Date.now()) / 60_000);
        throw new HttpError('SIGN-03', `Too many wrong attempts. Try again in ${left} ${left === 1 ? 'minute' : 'minutes'}.`, { retryAfter: left * 60 });
      }
    },
    fail(key) {
      if (seen.size > 10_000) for (const k of [...seen.keys()]) live(k);
      const entry = live(key) ?? { count: 0, until: Date.now() + windowMs };
      entry.count += 1;
      seen.set(key, entry);
    },
    clear: (key) => seen.delete(key),
  };
}

/** True only for a browser on the computer the portal runs on, not one that came through a proxy. */
function isThisComputer(req) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host ?? '')
    && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
}

/** The shop to sign in to, or null when there are several and none has been chosen yet. */
const chooseFrom = (retailers, chosenId) =>
  (retailers.length === 1 ? retailers[0] : retailers.find((retailer) => retailer.id === chosenId)) ?? null;

export function createAuth({ db, settings, codes, log = console }) {
  const byAddress = failureLimiter({ max: 30, windowMs: 15 * 60 * 1000 });
  // One visitor's wrong attempts on an account block only that visitor. The higher limit on everyone
  // together is for guessing spread over many addresses.
  const byVisitor = failureLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
  const byAccount = failureLimiter({ max: 50, windowMs: 15 * 60 * 1000 });
  let dummyHash;
  let deviceSecret;
  let setupCode = '';

  const tokenHash = (token) => sha256(token).toString('hex');
  const adminHash = async () => (await db.get(`SELECT value FROM settings WHERE key = 'adminPassword'`))?.value;

  async function hashAdminPassword(password) {
    if (typeof password !== 'string' || password.length < 10 || password.length > 200) {
      throw new HttpError('SIGN-07', 'Use at least 10 characters for the admin password.');
    }
    return hashPassword(password);
  }

  // The team and the main admin both use the admin area, so they share a cookie.
  const cookieName = (role) => `${role === 'staff' ? 'admin' : role}_session`;
  const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });

  async function startSession(req, res, role, { retailerId = null, staffId = null, days = settings.values[`${role === 'retailer' ? 'retailer' : 'admin'}Days`] } = {}) {
    const token = randomBytes(32).toString('base64url');
    const maxAge = days * DAY;
    await db.batch([
      { sql: 'DELETE FROM sessions WHERE expires_at < ?', args: [new Date().toISOString()] },
      {
        sql: 'INSERT INTO sessions (token_hash, role, retailer_id, staff_id, expires_at) VALUES (?, ?, ?, ?, ?)',
        args: [tokenHash(token), role, retailerId, staffId, new Date(Date.now() + maxAge).toISOString()],
      },
    ]);
    res.cookie(cookieName(role), token, { ...cookieOptions(req), maxAge });
  }

  /** Signs the mark of a browser that has signed in to this account. The key is made once and kept in the database. */
  async function signDevice(account, mark) {
    if (!deviceSecret) {
      await db.run(`INSERT INTO settings (key, value) VALUES ('deviceSecret', ?) ON CONFLICT (key) DO NOTHING`, [randomBytes(32).toString('hex')]);
      deviceSecret = (await db.get(`SELECT value FROM settings WHERE key = 'deviceSecret'`)).value;
    }
    return createHmac('sha256', deviceSecret).update(`${account}\n${mark}`).digest('base64url');
  }
  const deviceCookie = (account) => `${account.split(':')[0]}_device`;

  /** The mark of a browser that has signed in to this account before, or an empty string. */
  async function knownDevice(req, account) {
    const [mark, signature] = readCookie(req, deviceCookie(account)).split('.');
    if (!mark || !signature) return '';
    return timingSafeEqual(sha256(signature), sha256(await signDevice(account, mark))) ? mark : '';
  }

  async function rememberDevice(req, res, account) {
    const mark = randomBytes(16).toString('base64url');
    res.cookie(deviceCookie(account), `${mark}.${await signDevice(account, mark)}`, { ...cookieOptions(req), maxAge: 365 * DAY });
  }

  /**
   * Limits wrong attempts per visitor, and per account unless `account` is empty. A browser that has
   * signed in to the account before has a limit of its own, so strangers can't lock its owner out.
   */
  async function guarded(req, account, attempt) {
    const device = account && await knownDevice(req, account);
    const own = `${account} ${device ? `device:${device}` : `ip:${req.ip}`}`;
    const keys = device ? [[byVisitor, own]]
      : [[byAddress, `ip:${req.ip}`], ...(account ? [[byVisitor, own], [byAccount, account]] : [])];
    for (const [limiter, key] of keys) limiter.check(key);
    const result = await attempt();
    if (!result) for (const [limiter, key] of keys) limiter.fail(key);
    else byVisitor.clear(own);
    return result;
  }

  return {
    /**
     * Signs in with a password and a username, email address or phone number. Returns the retailer,
     * or the shops to choose from when the details fit more than one.
     */
    async signInRetailer(req, res, { login, password, chosenId }) {
      if (!codes.ways().password) throw new HttpError('SIGN-04', 'Passwords aren’t used here any more. Sign in with a code instead.');
      const contact = codes.contactOf(login);
      const account = `retailer:${contact || login.toLowerCase()}`;
      const shops = await guarded(req, account, async () => {
        const named = await db.get('SELECT * FROM retailers WHERE username = ? AND active = 1 AND type = ?', [login, 'franchise']);
        const others = contact ? await codes.retailersWith(contact) : [];
        const possible = [...(named ? [named] : []), ...others.filter((retailer) => retailer.id !== named?.id)]
          .filter((retailer) => retailer.password_hash).slice(0, 10);
        const right = [];
        for (const retailer of possible) {
          if (await passwordMatches(password, retailer.password_hash)) right.push(retailer);
          if (right[0] && right[0].id === named?.id) break; // A username belongs to one retailer only.
        }
        // Do the same work when nobody fits, so timing doesn't reveal who exists.
        dummyHash ??= await hashPassword('unused');
        if (!possible.length) await passwordMatches(password, dummyHash);
        return right.length ? right : null;
      });
      if (!shops) throw new HttpError('SIGN-02', 'Those details don’t match. Check them and try again.');
      const retailer = chooseFrom(shops, chosenId);
      if (retailer) {
        await startSession(req, res, 'retailer', { retailerId: retailer.id });
        await rememberDevice(req, res, account);
      }
      return { retailer, shops };
    },

    /** Signs in with a one-time code. Returns the same as signInRetailer. */
    async signInWithCode(req, res, { id, code, chosenId }) {
      const contact = await guarded(req, '', () => codes.check(id, code));
      if (!contact) throw new HttpError('CODE-06', 'That code isn’t right. Check it and try again.');
      const shops = await codes.retailersWith(contact);
      if (!shops.length) throw new HttpError('SIGN-05', 'This account can’t sign in at the moment.');
      const retailer = chooseFrom(shops, chosenId);
      if (retailer) {
        if (!(await codes.use(id))) throw new HttpError('CODE-08', 'That code has already been used. Ask for a new one.');
        await startSession(req, res, 'retailer', { retailerId: retailer.id });
      }
      return { retailer, shops };
    },

    /** Signs in someone from the team, with the username and password the admin gave them. */
    async signInStaff(req, res, { username, password }) {
      const account = `staff:${username.toLowerCase()}`;
      const person = await guarded(req, account, async () => {
        const found = await db.get('SELECT * FROM staff WHERE username = ? AND active = 1', [username]);
        dummyHash ??= await hashPassword('unused');
        return await passwordMatches(password, found?.password_hash ?? dummyHash) && found;
      });
      if (!person) throw new HttpError('SIGN-13', 'That username and password don’t match. Check them and try again.');
      await startSession(req, res, 'staff', { staffId: person.id });
      await rememberDevice(req, res, account);
    },

    /** Opens the order page for a shop on behalf of someone from the team. It lasts for one working day. */
    orderFor: (req, res, retailerId) => startSession(req, res, 'retailer', { retailerId, staffId: req.staff.id, days: 0.5 }),

    async signInAdmin(req, res, password) {
      const ok = await guarded(req, 'admin', async () => {
        const hash = await adminHash();
        return hash && passwordMatches(password, hash);
      });
      if (!ok) throw new HttpError('SIGN-06', 'That password isn’t right.');
      await startSession(req, res, 'admin');
      await rememberDevice(req, res, 'admin');
    },

    /**
     * A new portal has no admin password until someone chooses one. Online, a code from the
     * server's log is needed too, so a stranger who finds the address first can't take over.
     */
    async setupState(req) {
      if (await adminHash()) return { needed: false, team: Boolean(await db.get('SELECT id FROM staff WHERE active = 1 LIMIT 1')) };
      const codeNeeded = !isThisComputer(req);
      if (codeNeeded && !setupCode) {
        setupCode = randomPassword(12);
        log.warn(`To set up the portal, open /admin and enter this setup code: ${setupCode}`);
      }
      return { needed: true, codeNeeded };
    },

    async checkSetup(req, code) {
      const { needed, codeNeeded } = await this.setupState(req);
      if (!needed) throw new HttpError('SIGN-09', 'The portal is already set up. Reload the page to sign in.');
      if (!codeNeeded) return;
      const ok = await guarded(req, 'setup', async () =>
        typeof code === 'string' && timingSafeEqual(sha256(code.trim()), sha256(setupCode)));
      if (!ok) throw new HttpError('SIGN-10', 'That setup code isn’t right. Copy it from the server’s log.');
    },

    async createAdmin(req, res, password) {
      const { rowsAffected } = await db.run(
        `INSERT INTO settings (key, value) VALUES ('adminPassword', ?) ON CONFLICT (key) DO NOTHING`,
        [await hashAdminPassword(password)]);
      if (!rowsAffected) throw new HttpError('SIGN-09', 'The portal is already set up. Reload the page to sign in.');
      setupCode = '';
      await startSession(req, res, 'admin');
      await rememberDevice(req, res, 'admin');
    },

    /** Signs out every other admin browser. */
    async changeAdminPassword(req, res, current, next) {
      const ok = await guarded(req, 'admin', async () =>
        typeof current === 'string' && passwordMatches(current, await adminHash()));
      if (!ok) throw new HttpError('SIGN-08', 'Your current password isn’t right.');
      await db.batch([
        { sql: `UPDATE settings SET value = ? WHERE key = 'adminPassword'`, args: [await hashAdminPassword(next)] },
        { sql: `DELETE FROM sessions WHERE role = 'admin' OR staff_id = 0`, args: [] },
      ]);
      await startSession(req, res, 'admin');
    },

    signOut: (role) => async (req, res) => {
      const token = readCookie(req, cookieName(role));
      if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash(token)]);
      // A shop's page opened from the admin area closes with it.
      const shop = role === 'admin' && readCookie(req, 'retailer_session');
      if (shop) await db.run('DELETE FROM sessions WHERE token_hash = ? AND staff_id IS NOT NULL', [tokenHash(shop)]);
      res.clearCookie(cookieName(role), cookieOptions(req));
      res.json({ ok: true });
    },

    async requireRetailer(req, res, next) {
      const token = readCookie(req, 'retailer_session');
      req.retailer = token && (await db.get(
        `SELECT retailers.id, retailers.name, retailers.username, retailers.email, retailers.phone, retailers.address,
                retailers.customer_code, retailers.sold_to, retailers.plant, retailers.nilgiris_plant, retailers.so_name, retailers.cutoff,
                CASE WHEN staff_id = 0 THEN 'Admin' ELSE COALESCE(staff.name, '') END AS placed_by
         FROM sessions JOIN retailers ON retailers.id = sessions.retailer_id LEFT JOIN staff ON staff.id = sessions.staff_id
         WHERE token_hash = ? AND sessions.role = 'retailer' AND expires_at > ? AND retailers.active = 1
           AND (COALESCE(staff_id, 0) = 0 OR (staff.active = 1 AND staff.role = 'sales'))`,
        [tokenHash(token), new Date().toISOString()],
      ));
      if (!req.retailer) throw new HttpError('SIGN-01', 'You’ve been signed out. Sign in again to continue.');
      next();
    },

    async requireAdmin(req, res, next) {
      const token = readCookie(req, 'admin_session');
      const session = token && (await db.get(
        `SELECT sessions.role AS kind, staff.id, staff.name, staff.role FROM sessions LEFT JOIN staff ON staff.id = sessions.staff_id
         WHERE token_hash = ? AND expires_at > ? AND (sessions.role = 'admin' OR (sessions.role = 'staff' AND staff.active = 1))`,
        [tokenHash(token), new Date().toISOString()],
      ));
      if (!session) throw new HttpError('SIGN-01', 'You’ve been signed out. Reload the page and sign in to continue.');
      req.staff = session.kind === 'admin' ? { id: 0, name: 'Admin', role: 'admin' } : { id: session.id, name: session.name, role: session.role };
      next();
    },
  };
}
