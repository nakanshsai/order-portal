/** Builds an element. Text is always inserted as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (key === 'value') continue;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
  if (props.value !== undefined && props.value !== null) node.value = props.value; // After children: a select needs its options first.
  return node;
}

export class ApiError extends Error {
  constructor(status, body) {
    super(body.error ?? 'Something went wrong. Try again.');
    this.status = status;
    this.body = body;
  }
}

export async function api(path, { method = 'GET', body, timeout = 75_000 } = {}) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeout), // Long by default, because free hosting can take a minute to wake up.
    });
  } catch {
    throw new ApiError(0, { error: 'Can’t reach the server. Check your internet connection and try again.' });
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data);
  return data;
}

let toastTimer;
/** A short message at the bottom of the page. `tone` is success, warning or failed. */
export function toast(message, tone = 'success') {
  const box = document.getElementById('toast');
  box.textContent = message;
  box.className = `show ${tone}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), 5000);
}

/** Runs an action with its button disabled, and shows any error in `errorBox` or a toast. */
export async function busy(button, action, errorBox) {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  if (errorBox) errorBox.textContent = '';
  try {
    await action();
  } catch (error) {
    if (!(error instanceof ApiError)) console.error(error);
    const message = error instanceof ApiError ? error.message : 'Something went wrong. Reload the page and try again.';
    if (errorBox) errorBox.textContent = message;
    else toast(message, 'failed');
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

/** The code people know a product by: SAP's, or the portal's own until that has been added. */
export const productCode = (item) => item.sap_sku || item.sku;
export const mrp = (item) => (item.mrp ? `MRP ₹${item.mrp.toLocaleString('en-IN', { minimumFractionDigits: item.mrp % 1 ? 2 : 0 })}` : '');

export const plural = (count, one, many = `${one}s`) => `${count.toLocaleString('en-IN')} ${count === 1 ? one : many}`;

export const formatDate = (iso) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
export const formatTime = (iso) =>
  new Date(iso).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }).replace(' ', '\u00a0');

/** The order steps, by key. Their names come from the Settings page. */
export const STATUS = {};
export function setStatuses(statuses) {
  for (const key of Object.keys(STATUS)) delete STATUS[key];
  for (const { key, label } of statuses) STATUS[key] = label;
}

/** The kit's badge. Tones: neutral, muted, success, warning, failed, info. */
export const badge = (tone, label) => h('span', { class: `badge ${tone}` }, label);

const STATUS_TONE = { new: 'info', delivered: 'success', cancelled: 'muted cancelled' };
export const statusBadge = (key) => badge(STATUS_TONE[key] ?? 'neutral', STATUS[key]);

/** The logo files are in public/brand. `logo-full` is the one with the tagline. */
export const logo = (businessName, file = 'logo') =>
  h('img', { src: `/brand/${file}.png`, alt: businessName, ...(file === 'logo' ? { width: 345, height: 280 } : { width: 248, height: 235 }) });

export function field(label, input, hint) {
  const hintId = hint && `${input.id}-hint`;
  if (hintId) input.setAttribute('aria-describedby', hintId);
  return h('div', { class: 'field' },
    h('label', { for: input.id }, label), input, hint && h('p', { class: 'hint', id: hintId }, hint));
}

/** The product lines printed on a slip. `detailed` adds each product's code, pack size and MRP. */
export const slipLines = (items, { detailed = false } = {}) =>
  h('ul', { class: 'slip-lines' }, items.map((item) =>
    h('li', {}, h('span', { class: 'line-name' }, item.name,
      detailed && h('span', { class: 'sub' }, [productCode(item), item.pack_size, mrp(item)].filter(Boolean).join(', '))),
      h('span', { class: 'line-qty' }, h('b', {}, String(item.qty)), item.unit && ` ${item.unit}`))));

export const totalQuantity = (items) => items.reduce((sum, item) => sum + item.qty, 0);

/** How many different products are on a slip, and how much of everything together. */
export const slipTotals = (items) => {
  const line = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value.toLocaleString('en-IN')));
  return h('dl', { class: 'slip-totals' }, line('Total SKUs', items.length), line('Total quantity', totalQuantity(items)));
};

/** `after` goes below the button, for other ways to sign in. */
export function signInPage({ businessName, title, intro, fields, action, button: label = 'Sign in', after }) {
  const error = h('p', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'button primary', type: 'submit' }, label);
  const form = h('form', {
    class: 'sign-in',
    onsubmit: (event) => {
      event.preventDefault();
      busy(button, () => action(Object.fromEntries(new FormData(form))), error);
    },
  }, logo(businessName, 'logo-full'), h('h1', {}, title), h('p', {}, intro), fields, error, button, after && h('div', { class: 'other-ways' }, after));
  return h('main', { class: 'sign-in-page' }, form);
}
