/** An error whose message is safe and useful to show to the person using the portal. */
export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** Reads a single-line text field, or a multi-line one when `multiline` is set. */
export function text(value, label, { max = 120, required = false, multiline = false } = {}) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new HttpError(400, `${label} must be text.`);
  }
  let clean = (value ?? '').replace(/\r\n?/g, '\n');
  // Control characters have no place in names and could break email headers.
  clean = clean.replace(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, ' ').trim();
  if (required && !clean) throw new HttpError(400, `${label} is required.`);
  if (clean.length > max) throw new HttpError(400, `${label} can be at most ${max} characters.`);
  return clean;
}

export function id(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new HttpError(404, 'Not found.');
  return number;
}

export function whole(value, label, { min, max }) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new HttpError(400, `${label} must be a whole number from ${min} to ${max}.`);
  }
  return number;
}

export function emailAddress(value) {
  if (!/^[^\s@,;:<>()"]+@[^\s@,;:<>()"]+\.[^\s@,;:<>()"]+$/.test(value)) {
    throw new HttpError(400, `“${value}” isn’t a complete email address.`);
  }
  return value;
}
