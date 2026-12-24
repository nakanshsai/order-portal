import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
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
function failureLimiter({ max, windowMs }) {
  const seen = new Map();
  const live = (key) => {
    const entry = seen.get(key);
    if (entry && entry.until <= Date.now()) seen.delete(key);
    return seen.get(key);
  };
  return {
    check(key) {
      if ((live(key)?.count ?? 0) >= max) {
        throw new HttpError(429, 'Too many wrong attempts. Wait 15 minutes and try again.');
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

export function createAuth({ db, settings, log = console }) {
  const byAddress = failureLimiter({ max: 30, windowMs: 15 * 60 * 1000 });
  const byAccount = failureLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
  let dummyHash;
  let setupCode = '';

  const tokenHash = (token) => sha256(token).toString('hex');
  const adminHash = async () => (await db.get(`SELECT value FROM settings WHERE key = 'adminPassword'`))?.value;

  async function hashAdminPassword(password) {
    if (typeof password !== 'string' || password.length < 10 || password.length > 200) {
      throw new HttpError(400, 'Use at least 10 characters for the admin password.');
    }
    return hashPassword(password);
  }

  const cookieName = (role) => `${role}_session`;
  const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });

  async function startSession(req, res, role, retailerId = null) {
    const token = randomBytes(32).toString('base64url');
    const maxAge = settings.values[`${role}Days`] * DAY;
    await db.batch([
      { sql: 'DELETE FROM sessions WHERE expires_at < ?', args: [new Date().toISOString()] },
      {
        sql: 'INSERT INTO sessions (token_hash, role, retailer_id, expires_at) VALUES (?, ?, ?, ?)',
        args: [tokenHash(token), role, retailerId, new Date(Date.now() + maxAge).toISOString()],
      },
    ]);
    res.cookie(cookieName(role), token, { ...cookieOptions(req), maxAge });
  }

  async function guarded(req, account, attempt) {
    const keys = [[byAddress, `ip:${req.ip}`], [byAccount, `account:${account}`]];
    for (const [limiter, key] of keys) limiter.check(key);
    const result = await attempt();
    if (!result) for (const [limiter, key] of keys) limiter.fail(key);
    else byAccount.clear(`account:${account}`);
    return result;
  }

  return {
    async signInRetailer(req, res, username, password) {
      const retailer = await guarded(req, `retailer:${username.toLowerCase()}`, async () => {
        const found = await db.get('SELECT * FROM retailers WHERE username = ? AND active = 1', [username]);
        // Do the same work for an unknown username, so timing doesn't reveal which exist.
        dummyHash ??= await hashPassword('unused');
        const ok = await passwordMatches(password, found?.password_hash ?? dummyHash);
        return ok && found ? found : null;
      });
      if (!retailer) throw new HttpError(401, 'That username and password don’t match. Check both and try again.');
      await startSession(req, res, 'retailer', retailer.id);
      return retailer;
    },

    async signInAdmin(req, res, password) {
      const ok = await guarded(req, 'admin', async () => {
        const hash = await adminHash();
        return hash && passwordMatches(password, hash);
      });
      if (!ok) throw new HttpError(401, 'That password isn’t right.');
      await startSession(req, res, 'admin');
    },

    /**
     * A new portal has no admin password until someone chooses one. Online, a code from the
     * server's log is needed too, so a stranger who finds the address first can't take over.
     */
    async setupState(req) {
      if (await adminHash()) return { needed: false };
      const codeNeeded = !isThisComputer(req);
      if (codeNeeded && !setupCode) {
        setupCode = randomPassword(12);
        log.warn(`To set up the portal, open /admin and enter this setup code: ${setupCode}`);
      }
      return { needed: true, codeNeeded };
    },

    async checkSetup(req, code) {
      const { needed, codeNeeded } = await this.setupState(req);
      if (!needed) throw new HttpError(409, 'The portal is already set up. Reload the page to sign in.');
      if (!codeNeeded) return;
      const ok = await guarded(req, 'setup', async () =>
        typeof code === 'string' && timingSafeEqual(sha256(code.trim()), sha256(setupCode)));
      if (!ok) throw new HttpError(403, 'That setup code isn’t right. Copy it from the server’s log.');
    },

    async createAdmin(req, res, password) {
      const { rowsAffected } = await db.run(
        `INSERT INTO settings (key, value) VALUES ('adminPassword', ?) ON CONFLICT (key) DO NOTHING`,
        [await hashAdminPassword(password)]);
      if (!rowsAffected) throw new HttpError(409, 'The portal is already set up. Reload the page to sign in.');
      setupCode = '';
      await startSession(req, res, 'admin');
    },

    /** Signs out every other admin browser. */
    async changeAdminPassword(req, res, current, next) {
      const ok = await guarded(req, 'admin', async () =>
        typeof current === 'string' && passwordMatches(current, await adminHash()));
      if (!ok) throw new HttpError(403, 'Your current password isn’t right.');
      await db.batch([
        { sql: `UPDATE settings SET value = ? WHERE key = 'adminPassword'`, args: [await hashAdminPassword(next)] },
        { sql: `DELETE FROM sessions WHERE role = 'admin'`, args: [] },
      ]);
      await startSession(req, res, 'admin');
    },

    signOut: (role) => async (req, res) => {
      const token = readCookie(req, cookieName(role));
      if (token) await db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash(token)]);
      res.clearCookie(cookieName(role), cookieOptions(req));
      res.json({ ok: true });
    },

    async requireRetailer(req, res, next) {
      const token = readCookie(req, 'retailer_session');
      req.retailer = token && (await db.get(
        `SELECT retailers.id, retailers.name, retailers.username, retailers.email, retailers.phone, retailers.address
         FROM sessions JOIN retailers ON retailers.id = sessions.retailer_id
         WHERE token_hash = ? AND role = 'retailer' AND expires_at > ? AND retailers.active = 1`,
        [tokenHash(token), new Date().toISOString()],
      ));
      if (!req.retailer) throw new HttpError(401, 'Sign in to continue.');
      next();
    },

    async requireAdmin(req, res, next) {
      const token = readCookie(req, 'admin_session');
      const session = token && (await db.get(
        `SELECT role FROM sessions WHERE token_hash = ? AND role = 'admin' AND expires_at > ?`,
        [tokenHash(token), new Date().toISOString()],
      ));
      if (!session) throw new HttpError(401, 'Sign in to continue.');
      next();
    },
  };
}
