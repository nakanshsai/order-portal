import { ERRORS } from './errors.js';

/** An error with a code from errors.js. `ref` is the reference an admin can look up on the Help page. */
export class ApiError extends Error {
  constructor(code, message, { status = 0, body = {} } = {}) {
    super(message ?? ERRORS[code]?.[1] ?? 'Something went wrong. Try again.');
    this.code = code;
    this.status = status;
    this.body = body;
    this.ref = body.ref ?? '';
  }

  /** True when the portal couldn't be reached or isn't ready, so the same thing may work in a moment. */
  get connection() {
    return this.code.startsWith('NET-') || this.status === 503;
  }
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const online = () => navigator.onLine !== false;

async function once(path, { method = 'GET', body, upload, timeout = 75_000, file = '' }) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), timeout); // Long by default, because free hosting can take a minute to wake up.
  let response;
  let content;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body || upload ? { 'Content-Type': upload ? 'application/octet-stream' : 'application/json' } : undefined,
      body: upload ?? (body && JSON.stringify(body)),
      signal: stop.signal,
    });
    content = await response.blob();
  } catch {
    if (!online()) throw new ApiError('NET-01', 'No internet connection. Check your mobile data or Wi-Fi.');
    if (stop.signal.aborted) throw new ApiError('NET-03', 'The portal took too long to answer. Try again.');
    throw new ApiError('NET-02', 'Can’t reach the portal. Check your internet connection and try again.');
  } finally {
    clearTimeout(timer);
  }
  if (file && response.ok && content.type.startsWith(file)) return content;

  let data;
  try { data = JSON.parse(await content.text()); } catch { /* Not from the portal: a proxy, or a Wi-Fi sign-in page. */ }
  if (!data || typeof data !== 'object') {
    throw response.status >= 500 ? new ApiError('NET-04', 'The portal is starting up or being updated. Try again in a minute.')
      : new ApiError('NET-05', 'Something other than the portal answered. If you’re on public Wi-Fi, sign in to it first.');
  }
  if (!response.ok) throw new ApiError(data.code ?? 'SYS-01', data.error, { status: response.status, body: data });
  return data;
}

let saving = 0;
window.addEventListener('beforeunload', (event) => { if (saving) event.preventDefault(); });

/**
 * Asks the server for something. A short break in the connection is retried quietly: always when
 * reading, and when saving only if `repeat` says doing it twice is harmless. With `file`, the start
 * of a content type, it returns the file itself. `upload` is a File to send as it is.
 */
export async function api(path, { repeat, ...options } = {}) {
  const reading = !options.method || options.method === 'GET';
  const waits = repeat ?? reading ? [800, 2500] : [];
  if (!reading) saving += 1;
  try {
    for (;;) {
      try {
        return await once(path, options);
      } catch (error) {
        if (!error.connection || error.code === 'NET-03' || !online() || !waits.length) throw error;
        await sleep(waits.shift());
      }
    }
  } finally {
    if (!reading) saving -= 1;
  }
}

// ---- Problems on the page itself ----

let reports = 0;
/** Tells the admin's Help page about a crash, and returns an error that can be shown. */
export async function crashed(error) {
  console.error(error);
  let ref = '';
  if (reports < 5) {
    reports += 1;
    const detail = String(error?.stack ?? error).slice(0, 1200);
    ({ ref } = await once('/problems', { method: 'POST', body: { code: 'APP-01', place: location.pathname + location.hash, detail }, timeout: 5000 })
      .catch(() => ({ ref: '' })));
  }
  return new ApiError('APP-01', 'Something on this page stopped working. Reload the page and try again.', { body: { ref } });
}
