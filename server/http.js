import { ERRORS } from '../public/js/errors.js';

/**
 * An error whose message is safe and useful to show to the person using the portal. `code` is one
 * from the list in public/js/errors.js, which also decides the status. `extra` is sent along with it.
 */
export class HttpError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    if (!ERRORS[code]?.[0]) throw new TypeError(`${code} isn’t a server error in errors.js`);
    [this.status] = ERRORS[code];
    this.code = code;
    this.extra = extra;
  }
}

/** Reads a single-line text field, or a multi-line one when `multiline` is set. */
export function text(value, label, { max = 120, required = false, multiline = false } = {}) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new HttpError('FORM-07', `${label} must be text.`);
  }
  let clean = (value ?? '').replace(/\r\n?/g, '\n');
  // Control characters have no place in names and could break email headers.
  clean = clean.replace(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, ' ').trim();
  if (required && !clean) throw new HttpError('FORM-01', `${label} is required.`);
  if (clean.length > max) throw new HttpError('FORM-02', `${label} can be at most ${max} characters.`);
  return clean;
}

export function id(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new HttpError('SYS-03', 'Not found.');
  return number;
}

export function whole(value, label, { min, max }) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new HttpError('FORM-03', `${label} must be a whole number from ${min} to ${max}.`);
  }
  return number;
}

/** Reads a price such as 45, 45.50, ₹1,200 or Rs. 45/-. Empty and 0 both mean there isn't one. */
export function price(value, label) {
  const clean = String(value ?? '').replace(/^\s*(₹|rs\.?|inr)\s*/i, '').replace(/\/-\s*$/, '').replaceAll(',', '').trim();
  if (!clean) return null;
  if (!/^\d{1,7}(\.\d{1,2}0*)?$/.test(clean)) throw new HttpError('FORM-04', `${label} must be a price, such as 45 or 45.50.`);
  return Number(clean) || null;
}

export function emailAddress(value) {
  if (!/^[^\s@,;:<>()"]+@[^\s@,;:<>()"]+\.[^\s@,;:<>()"]+$/.test(value)) {
    throw new HttpError('FORM-05', `“${value}” isn’t a complete email address.`);
  }
  return value;
}
