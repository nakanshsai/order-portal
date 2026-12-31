import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { emailAddress, HttpError, text } from './http.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const WAIT = 30 * SECOND;
const MAX_GUESSES = 5;
// How many codes one email address or phone number can ask for. With MAX_GUESSES, guessing stays hopeless.
const LIMITS = [[15 * MINUTE, 5], [DAY, 20]];

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const isEmail = (contact) => contact.includes('@');

/**
 * One way of writing each phone number: digits only, starting with the country code. So
 * 98200 00000, 098200-00000 and +91 98200 00000 are the same phone. Empty if it isn't a full number.
 */
export function phoneDigits(value, countryCode) {
  const international = /^\s*(\+|00)/.test(value);
  let digits = value.replace(/\D/g, '').replace(/^0+/, '');
  if (!international && digits.length <= 10) digits = countryCode + digits;
  return (digits.startsWith('91') ? /^91\d{10}$/ : /^\d{9,15}$/).test(digits) ? digits : '';
}

/** Sends a code by SMS. In India the wording is the template registered with the SMS service. */
export function createSms(values, { fetcher = fetch } = {}) {
  if (values.smsService !== 'msg91') return { kind: 'off' };
  return {
    kind: 'msg91',
    async send(mobile, code) {
      const query = new URLSearchParams({
        template_id: values.msg91Template, mobile, otp: code, otp_expiry: String(values.codeMinutes),
      });
      const response = await fetcher(`https://control.msg91.com/api/v5/otp?${query}`, {
        method: 'POST',
        headers: { authkey: values.msg91Key, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(15_000),
      });
      // MSG91 can report a problem with status 200, so its own answer is what counts.
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body.type !== 'success') {
        throw new Error(`MSG91 refused the message (${response.status}): ${body.message ?? 'no reason given'}`);
      }
    },
  };
}

/** One-time codes, for signing in with an email address or phone number. */
export function createCodes({ db, settings, mailer, makeSms = createSms, log = console }) {
  /** How retailers can sign in right now. Passwords always work while no codes can be sent. */
  function ways() {
    const email = settings.values.emailCodes && mailer.kind !== 'preview';
    const sms = makeSms(settings.values).kind !== 'off';
    return { email, sms, password: settings.values.passwordSignIn || !(email || sms) };
  }

  /** The email address or phone number someone typed, written one way. Empty if it's neither. */
  function contactOf(typed) {
    return isEmail(typed) ? typed.toLowerCase() : phoneDigits(typed, settings.values.countryCode);
  }

  /** The active franchise stores with this email address or phone number. One owner can have several shops. */
  async function retailersWith(contact) {
    if (isEmail(contact)) return db.all(`SELECT * FROM retailers WHERE active = 1 AND type = 'franchise' AND email = ? COLLATE NOCASE ORDER BY name`, [contact]);
    // Phone numbers are kept as they were typed, so they're compared here rather than in the database.
    return (await db.all(`SELECT * FROM retailers WHERE active = 1 AND type = 'franchise' AND phone != '' ORDER BY name`))
      .filter((retailer) => contactOf(retailer.phone) === contact);
  }

  /** Checks that a code can be sent to what someone typed. */
  function readContact(typed) {
    const { email, sms } = ways();
    const label = email && sms ? 'Email or phone number' : email ? 'Email' : 'Phone number';
    const clean = text(typed, label, { max: 200, required: true });
    if (!email && !sms) throw new HttpError('CODE-01', 'Codes aren’t being sent yet. Sign in with your password.');
    if (isEmail(clean)) {
      if (!email) throw new HttpError('CODE-02', 'Enter your phone number. Codes are sent by SMS.');
      return contactOf(emailAddress(clean));
    }
    if (!sms) throw new HttpError('CODE-03', 'Enter your email address. Codes are sent by email.');
    const contact = contactOf(clean);
    if (!contact) throw new HttpError('FORM-06', `“${clean}” isn’t a complete phone number.`);
    return contact;
  }

  const send = (contact, code) =>
    (isEmail(contact) ? mailer.sendCode(contact, code) : makeSms(settings.values).send(contact, code));
  const newCode = () => String(randomInt(1_000_000)).padStart(6, '0');
  const ago = (ms) => new Date(Date.now() - ms).toISOString();

  return {
    ways,
    contactOf,
    retailersWith,

    /**
     * Makes a code and sends it, if a retailer has this email address or phone number. The answer
     * is the same either way, so nobody can use this page to find out who your retailers are.
     */
    async request(typed) {
      const contact = readContact(typed);
      const recent = await db.all('SELECT created_at FROM sign_in_codes WHERE contact = ? AND created_at > ? ORDER BY created_at DESC',
        [contact, ago(DAY)]);
      const wait = recent.length ? Date.parse(recent[0].created_at) + WAIT - Date.now() : 0;
      if (wait > 0) throw new HttpError('CODE-04', `Wait ${Math.ceil(wait / SECOND)} seconds, then ask for another code.`, { retryAfter: Math.ceil(wait / SECOND) });
      for (const [period, max] of LIMITS) {
        if (recent.filter((row) => row.created_at > ago(period)).length >= max) {
          throw new HttpError('CODE-05', `That’s too many codes. Try again ${period === DAY ? 'tomorrow' : 'in 15 minutes'}.`);
        }
      }

      const id = randomBytes(32).toString('base64url');
      const code = newCode();
      const { codeMinutes } = settings.values;
      const known = (await retailersWith(contact)).length > 0;
      await db.batch([
        { sql: 'DELETE FROM sign_in_codes WHERE created_at < ?', args: [ago(DAY)] },
        {
          sql: 'INSERT INTO sign_in_codes (id_hash, code_hash, contact, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
          // The id is part of the scrambled code, and only the browser that asked has it.
          args: [sha256(id), sha256(`${id}:${code}`), contact, known ? 'sending' : 'unknown', ago(0), ago(-codeMinutes * MINUTE)],
        },
      ]);
      // Sent after replying, so the time taken doesn't show whether the retailer exists.
      if (known) {
        const finish = (status, error = '') =>
          db.run('UPDATE sign_in_codes SET status = ?, error = ? WHERE id_hash = ?', [status, error, sha256(id)]);
        send(contact, code).then(() => finish('sent'), (error) => {
          log.error(`A sign-in code couldn’t be sent: ${error?.message ?? error}`);
          return finish('failed', String(error?.message ?? error).slice(0, 300));
        }).catch((error) => log.error('Sign-in code error:', error));
      }
      return { id, wait: WAIT / SECOND, minutes: codeMinutes };
    },

    /** The email address or phone number a code was sent to, or null if the code is wrong. */
    async check(id, code) {
      // Counting the guess before looking at it means a burst of guesses can't slip past the limit.
      const [row] = await db.all(
        `UPDATE sign_in_codes SET attempts = attempts + 1
         WHERE id_hash = ? AND used_at = '' AND attempts < ? AND expires_at > ? RETURNING contact, code_hash`,
        [sha256(id), MAX_GUESSES, ago(0)]);
      if (!row) throw new HttpError('CODE-07', 'That code has expired or was tried too many times. Ask for a new one.');
      if (!timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(sha256(`${id}:${code}`)))) return null;
      // Right, so it isn't a guess. It can be needed again to choose between several shops.
      await db.run('UPDATE sign_in_codes SET attempts = 0 WHERE id_hash = ?', [sha256(id)]);
      return row.contact;
    },

    /** Each code signs in once. False if it already has. */
    async use(id) {
      const result = await db.run(`UPDATE sign_in_codes SET used_at = ? WHERE id_hash = ? AND used_at = ''`, [ago(0), sha256(id)]);
      return result.rowsAffected === 1;
    },

    /** Sends a code that signs nobody in, and says what went wrong if it can't be sent. */
    async test(typed) {
      const contact = readContact(typed);
      try {
        await send(contact, newCode());
      } catch (error) {
        throw new HttpError('CODE-09', String(error?.message ?? error).slice(0, 300));
      }
    },

    /** Codes that couldn't be sent in the last day, unless one of the same kind has been sent since. */
    async failures() {
      const failed = await db.all(
        `SELECT error FROM sign_in_codes f WHERE status = 'failed' AND created_at > ? AND NOT EXISTS (
           SELECT 1 FROM sign_in_codes s WHERE s.status = 'sent' AND s.created_at > f.created_at
             AND (instr(s.contact, '@') > 0) = (instr(f.contact, '@') > 0))
         ORDER BY created_at DESC`, [ago(DAY)]);
      return { count: failed.length, error: failed[0]?.error ?? '' };
    },
  };
}
