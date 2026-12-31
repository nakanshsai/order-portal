import { randomBytes } from 'node:crypto';
import { emailAddress, HttpError, text, whole } from './http.js';

/** The first version's sign-in message, from when a password was the only way in. */
const OLD_SIGN_IN_MESSAGE = 'Sign in with your username and password to place an order.';

/** What a new portal starts with. The admin can change every one of these on the Settings page. */
const START = {
  businessName: '',
  timeZone: 'UTC',
  signInMessage: 'Sign in to place an order.',
  helpPhone: '',
  helpEmail: '',

  emailService: 'off',
  orderEmailTo: '',
  emailFrom: '',
  resendKey: '',
  smtpHost: '',
  smtpPort: 465,
  smtpUser: '',
  smtpPassword: '',

  orderSubject: 'Order {number} from {retailer}, {date}',
  copySubject: 'Your {business} order {number}, {date}',
  copyMessage: 'We’ve received this order from {retailer}. To change it, reply to this email.',

  emailCodes: true, // Used once emails are being sent.
  smsService: 'off',
  msg91Key: '',
  msg91Template: '',
  countryCode: '91',
  passwordSignIn: true,
  codeMinutes: 10,
  codeSubject: '{code} is your {business} sign-in code',
  codeMessage: 'Enter this code to sign in. It works for {minutes} minutes. If you didn’t ask for it, you can ignore this email.',

  orderNumberFrom: 1001,
  maxQuantity: 9999,
  // New orders start at "new", and "cancelled" orders are left out of the totals, so those
  // two always exist. Everything can be renamed, and other steps can be added or removed.
  statuses: [
    { key: 'new', label: 'New' },
    { key: 'confirmed', label: 'Confirmed' },
    { key: 'delivered', label: 'Delivered' },
    { key: 'cancelled', label: 'Cancelled' },
  ],

  // Orders placed before the cut-off are delivered on the next delivery day. Empty means there's no cut-off.
  orderCutoff: '11:00',
  afterCutoff: 'next',
  deliveryDays: [0, 1, 2, 3, 4, 5, 6], // Sunday is 0.

  plants: [],
  sapDocType: 'ZSSO',
  sapSalesOrg: 'BB00',
  sapChannel: 'OC',
  sapDivision: '00',
  sapDescription: 'X',
  sapText: 'X',
  sapDate: 'order',
  sapPo: '{customer}{day}{channel}',
  sapSfaPo: 'reference',

  // Products in a focused MC go in BrandBridge's SAP file, and the rest in the Nilgiris one. While
  // none are chosen, everything goes in BrandBridge's. Empty Nilgiris columns are the same as BrandBridge's.
  focusedMcs: [],
  nilgirisDocType: '',
  nilgirisSalesOrg: '',
  nilgirisChannel: '',
  nilgirisDivision: '',
  nilgirisPlant: '',

  retailerDays: 60,
  adminDays: 14,
};

/** Never sent back to the browser. */
const SECRETS = ['resendKey', 'smtpPassword', 'msg91Key'];
const ORDER_DETAILS = ['number', 'retailer', 'date', 'business'];
const PO_DETAILS = ['customer', 'day', 'channel', 'number'];
const TEXT_DETAILS = ['so', 'reference', 'expiry', 'number'];
const CODE_DETAILS = ['code', 'business', 'minutes'];

/** Puts an order's details into wording such as "Order {number} from {retailer}". */
export const fill = (wording, details) => wording.replace(/\{(\w+)\}/g, (match, name) => details[name] ?? match);

export const splitAddresses = (list) => list.split(',').map((part) => part.trim()).filter(Boolean);

const wording = (label, names, options) => (value) => {
  const clean = text(value, label, { max: 150, required: true, ...options });
  const unknown = [...clean.matchAll(/\{(\w*)\}/g)].find(([, name]) => !names.includes(name));
  if (unknown) {
    throw new HttpError('SET-01', `${label} can’t use ${unknown[0]}. Use ${names.map((name) => `{${name}}`).join(', ')}.`);
  }
  return clean;
};

const oneOf = (choices, message, code = 'SET-02') => (value) => {
  if (!choices.includes(value)) throw new HttpError(code, message);
  return value;
};
const yesNo = oneOf([true, false], 'Reload the page and try again.', 'FORM-07');

/** Reads a time such as 11:00. Empty means there isn't one. */
export function timeOfDay(value, label) {
  const clean = text(value, label, { max: 8 });
  if (clean && !/^([01]\d|2[0-3]):[0-5]\d$/.test(clean)) throw new HttpError('SET-10', `${label} must be a time, such as 11:00.`);
  return clean;
}

const CHECKS = {
  businessName: (value) => text(value, 'Business name', { max: 60, required: true }),
  timeZone(value) {
    try {
      return new Intl.DateTimeFormat('en', { timeZone: text(value, 'Time zone', { required: true }) }) && value;
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError('SET-02', 'Choose a time zone from the list.');
    }
  },
  signInMessage: (value) => text(value, 'Sign-in message', { max: 200, required: true }),
  helpPhone(value) {
    const clean = text(value, 'Help phone', { max: 40 });
    if (clean && clean.replace(/\D/g, '').length < 6) throw new HttpError('FORM-06', `“${clean}” isn’t a complete phone number.`);
    return clean;
  },
  helpEmail(value) {
    const clean = text(value, 'Help email', { max: 200 });
    return clean && emailAddress(clean);
  },

  emailService: oneOf(['off', 'resend', 'smtp'], 'Choose how to send emails.'),
  orderEmailTo: (value) =>
    splitAddresses(text(value, 'Send orders to', { max: 500 })).map((address) => emailAddress(address)).join(', '),
  emailFrom(value) {
    const clean = text(value, 'Send from', { max: 200 });
    const named = /^([^<>"]*)<([^<>]*)>$/.exec(clean); // For example: BrandBridge <orders@example.com>
    if (clean) emailAddress((named ? named[2] : clean).trim());
    return clean;
  },
  resendKey: (value) => text(value, 'Resend API key', { max: 200 }),
  smtpHost: (value) => text(value, 'Mail server', { max: 200 }),
  smtpPort: (value) => whole(value, 'Port', { min: 1, max: 65535 }),
  smtpUser: (value) => text(value, 'Mailbox username', { max: 200 }),
  smtpPassword: (value) => text(value, 'Mailbox password', { max: 200 }),

  orderSubject: wording('Subject of the order email', ORDER_DETAILS),
  copySubject: wording('Subject of the retailer’s copy', ORDER_DETAILS),
  copyMessage: wording('Message in the retailer’s copy', ORDER_DETAILS, { max: 1000, multiline: true }),

  emailCodes: yesNo,
  smsService: oneOf(['off', 'msg91'], 'Choose how to send SMS codes.'),
  msg91Key: (value) => text(value, 'MSG91 auth key', { max: 200 }),
  msg91Template: (value) => text(value, 'MSG91 template ID', { max: 100 }),
  countryCode(value) {
    const clean = text(value, 'Country code', { max: 5, required: true }).replace(/^\+/, '');
    if (!/^[1-9]\d{0,3}$/.test(clean)) throw new HttpError('SET-03', 'Country code must be digits, such as 91.');
    return clean;
  },
  passwordSignIn: yesNo,
  codeMinutes: (value) => whole(value, 'Minutes a code works', { min: 2, max: 60 }),
  codeSubject: wording('Subject of the code email', CODE_DETAILS),
  codeMessage: wording('Message in the code email', CODE_DETAILS, { max: 1000, multiline: true }),

  maxQuantity: (value) => whole(value, 'Largest quantity', { min: 1, max: 1_000_000 }),
  orderCutoff: (value) => timeOfDay(value, 'Cut-off time'),
  afterCutoff: oneOf(['next', 'closed'], 'Choose what happens after the cut-off.'),
  deliveryDays(value) {
    const days = Array.isArray(value) ? [...new Set(value)].sort() : [];
    if (!days.length || days.some((day) => ![0, 1, 2, 3, 4, 5, 6].includes(day))) throw new HttpError('SET-11', 'Tick at least one delivery day.');
    return days;
  },
  /** One plant on each line: its code, then its name. */
  plants(value) {
    const plants = text(value, 'Plants', { max: 5000, multiline: true }).split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const [, code, name] = /^(\S+)\s*(.*)$/.exec(line);
      return { code: text(code, 'Each plant code', { max: 10 }), name: text(name, 'Each plant name', { max: 80 }) };
    });
    const twice = plants.find(({ code }, index) => plants.findIndex((plant) => plant.code === code) !== index);
    if (twice) throw new HttpError('SET-12', `Plant ${twice.code} is listed twice.`);
    return plants;
  },
  sapDocType: (value) => text(value, 'Doc type', { max: 10, required: true }),
  sapSalesOrg: (value) => text(value, 'Sales organisation', { max: 10, required: true }),
  sapChannel: (value) => text(value, 'Distribution channel', { max: 10, required: true }),
  sapDivision: (value) => text(value, 'Division', { max: 10, required: true }),
  sapDescription: (value) => text(value, 'Description column', { max: 40 }),
  sapText: wording('Text column', TEXT_DETAILS, { max: 40, required: false }),
  sapDate: oneOf(['order', 'delivery'], 'Choose which date goes to SAP.'),
  sapPo: wording('PO number', PO_DETAILS, { max: 60 }),
  sapSfaPo: oneOf(['reference', 'usual'], 'Choose the PO number for SFA orders.'),
  focusedMcs(value) {
    if (!Array.isArray(value) || value.length > 1000) throw new HttpError('FORM-07', 'Reload the page and try again.');
    const names = value.map((name) => text(name, 'Each MC', { max: 60 })).filter(Boolean);
    return [...new Map(names.map((name) => [name.toLowerCase(), name])).values()];
  },
  nilgirisDocType: (value) => text(value, 'Nilgiris doc type', { max: 10 }),
  nilgirisSalesOrg: (value) => text(value, 'Nilgiris sales organisation', { max: 10 }),
  nilgirisChannel: (value) => text(value, 'Nilgiris distribution channel', { max: 10 }),
  nilgirisDivision: (value) => text(value, 'Nilgiris division', { max: 10 }),
  nilgirisPlant: (value) => text(value, 'Nilgiris plant code', { max: 10 }),
  retailerDays: (value) => whole(value, 'Days retailers stay signed in', { min: 1, max: 365 }),
  adminDays: (value) => whole(value, 'Days you stay signed in', { min: 1, max: 365 }),
};

export async function openSettings(db) {
  const saved = await db.all('SELECT key, value FROM settings');
  let values = { ...START };
  for (const { key, value } of saved) {
    if (key in START && value !== JSON.stringify(OLD_SIGN_IN_MESSAGE)) values[key] = JSON.parse(value);
  }

  const lastNumber = async () => (await db.get('SELECT COALESCE(MAX(number), 0) AS last FROM orders')).last;

  async function checkStatuses(list) {
    if (!Array.isArray(list) || list.length > 12) throw new HttpError('SET-04', 'Use at most 12 order steps.');
    const known = new Set(values.statuses.map((status) => status.key));
    const statuses = list.map((status) => ({
      key: known.has(status?.key) ? status.key : `step-${randomBytes(4).toString('hex')}`,
      label: text(status?.label, 'Each order step', { max: 30, required: true }),
    }));
    const keys = statuses.map((status) => status.key);
    if (keys[0] !== 'new' || keys.at(-1) !== 'cancelled' || new Set(keys).size !== keys.length) {
      throw new HttpError('FORM-07', 'Reload the page and try again.');
    }
    if (new Set(statuses.map((status) => status.label.toLowerCase())).size !== statuses.length) {
      throw new HttpError('SET-05', 'Give each order step a different name.');
    }
    const used = await db.all('SELECT status, COUNT(*) AS count FROM orders GROUP BY status');
    const missing = used.find(({ status }) => !keys.includes(status));
    if (missing) {
      const { label } = values.statuses.find((status) => status.key === missing.status) ?? { label: missing.status };
      throw new HttpError('SET-06', `${missing.count} ${missing.count === 1 ? 'order is' : 'orders are'} marked ${label}. Change ${missing.count === 1 ? 'its' : 'their'} status first, or rename the step instead.`);
    }
    return statuses;
  }

  /** Checks only the settings that were sent, so each part of the page saves on its own. */
  async function check(body) {
    const changes = {};
    for (const [key, read] of Object.entries(CHECKS)) {
      if (body[key] === undefined) continue;
      const value = read(body[key]);
      if (SECRETS.includes(key) && !value) continue; // Left empty: keep the saved one.
      changes[key] = value;
    }
    for (const key of SECRETS) if (body.remove?.includes?.(key)) changes[key] = '';
    if (body.statuses !== undefined) changes.statuses = await checkStatuses(body.statuses);
    if (body.nextOrderNumber !== undefined) {
      const last = await lastNumber();
      const next = whole(body.nextOrderNumber, 'Next order number', { min: 1, max: 1_000_000_000 });
      if (next <= last) throw new HttpError('SET-07', `Next order number must be higher than ${last}, the last one used.`);
      changes.orderNumberFrom = next;
    }

    const after = { ...values, ...changes };
    if (after.emailService !== 'off') {
      const missing = [
        [after.orderEmailTo, 'the address orders go to'],
        [after.emailFrom, 'the address emails come from'],
        after.emailService === 'resend' ? [after.resendKey, 'the Resend API key'] : [after.smtpHost, 'the mail server'],
      ].find(([value]) => !value);
      if (missing) throw new HttpError('SET-08', `Add ${missing[1]}, or set sending to off.`);
    }
    if (after.smsService !== 'off' && !(after.msg91Key && after.msg91Template)) {
      throw new HttpError('SET-09', `Add the MSG91 ${after.msg91Key ? 'template ID' : 'auth key'}, or set SMS codes to off.`);
    }
    return changes;
  }

  async function save(changes) {
    if (!Object.keys(changes).length) return;
    await db.batch(Object.entries(changes).map(([key, value]) => ({
      sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      args: [key, JSON.stringify(value)],
    })));
    values = { ...values, ...changes };
  }

  return {
    get values() { return values; },
    check,
    save,
    /** Everything for the Settings page. Keys and passwords are reported only as saved or not. */
    async view() {
      const { orderNumberFrom, ...rest } = values;
      const view = { ...rest, nextOrderNumber: Math.max(orderNumberFrom, (await lastNumber()) + 1), saved: {} };
      for (const key of SECRETS) {
        view.saved[key] = Boolean(view[key]);
        delete view[key];
      }
      return view;
    },
  };
}
