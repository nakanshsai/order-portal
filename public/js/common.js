import { ApiError, crashed } from './api.js';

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

/** Sorts items into lists by what `keyOf` gives. Map.groupBy does this too, but phones from before 2024 don't have it. */
export function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (groups.has(key)) groups.get(key).push(item); else groups.set(key, [item]);
  }
  return groups;
}

/** What went wrong, followed by its code, and the reference if there is one. */
export const problemText = (error) => h('span', {}, error.message, ' ',
  error.code && h('span', { class: 'error-code' }, error.ref ? `${error.code}, reference ${error.ref}` : error.code));

let toastTimer;
/** A short message, or an error, at the bottom of the page. `tone` is success, warning or failed. */
export function toast(message, tone = 'success') {
  const box = document.getElementById('toast');
  const isError = message instanceof Error;
  box.replaceChildren(isError ? problemText(message) : h('span', {}, message));
  box.className = `show ${isError ? 'failed' : tone}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('show'), isError ? 9000 : 5000);
}

/** Runs an action with its button disabled, and shows any error in `errorBox` or a toast. */
export async function busy(button, action, errorBox) {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  errorBox?.replaceChildren();
  try {
    await action();
  } catch (thrown) {
    const error = thrown instanceof ApiError ? thrown : await crashed(thrown);
    if (errorBox) {
      errorBox.replaceChildren(problemText(error));
      errorBox.scrollIntoView({ block: 'nearest' }); // On a phone the button stays in view while the error may not be.
    } else toast(error);
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

/** The code people know a product by: SAP's, or the portal's own until that has been added. */
export const productCode = (item) => item.sap_sku || item.sku;
/** Both codes, for places where people look a product up by either one. */
export const productCodes = (item) => [item.sku, item.sap_sku && item.sap_sku !== item.sku && `SAP ${item.sap_sku}`].filter(Boolean);
export const mrp = (item) => (item.mrp ? `MRP ₹${item.mrp.toLocaleString('en-IN', { minimumFractionDigits: item.mrp % 1 ? 2 : 0 })}` : '');

export const plural = (count, one, many = `${one}s`) => `${count.toLocaleString('en-IN')} ${count === 1 ? one : many}`;

export const formatDate = (iso) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
export const formatTime = (iso) =>
  new Date(iso).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }).replace(' ', '\u00a0');

/** A day such as 2026-01-31 as Sat, 31 Jan 2026. */
export const formatDay = (day) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
/** 14:05 as 2:05 pm. */
export const sayTime = (time) => formatTime(`2026-01-01T${time}:00`);

/** The order steps, by key. Their names come from the Settings page. */
export const STATUS = {};
export function setStatuses(statuses) {
  for (const key of Object.keys(STATUS)) delete STATUS[key];
  for (const { key, label } of statuses) STATUS[key] = label;
}

/** The kit's badge. Tones: neutral, muted, success, warning, failed, info. */
export const badge = (tone, label) => h('span', { class: `badge ${tone}` }, label);

const STATUS_TONE = { new: 'info', delivered: 'success', cancelled: 'muted cancelled' };
export const statusBadge = (key) => badge(STATUS_TONE[key] ?? 'neutral', STATUS[key] ?? 'Being updated');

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
      detailed && h('span', { class: 'sub' }, [...productCodes(item), item.pack_size, mrp(item)].filter(Boolean).join(', '))),
      h('span', { class: 'line-qty' }, h('b', {}, String(item.qty)), item.unit && ` ${item.unit}`))));

export const totalQuantity = (items) => items.reduce((sum, item) => sum + item.qty, 0);

/** How many different products are on a slip, and how much of everything together. */
export const slipTotals = (items) => {
  const line = (label, value) => h('div', {}, h('dt', {}, label), h('dd', {}, value.toLocaleString('en-IN')));
  return h('dl', { class: 'slip-totals' }, line('Total SKUs', items.length), line('Total quantity', totalQuantity(items)));
};

/** Who to ask when something goes wrong, as set on the Settings page. */
export function helpLine({ phone, email } = {}, words = 'Need help?') {
  if (!phone && !email) return '';
  return h('p', { class: 'help-line' }, `${words} `,
    phone && ['Call ', h('a', { href: `tel:${phone.replace(/[^\d+]/g, '')}` }, phone)], phone && email && ' or ',
    email && [phone ? 'write to ' : 'Write to ', h('a', { href: `mailto:${email}` }, email)], '.');
}

/** `after` goes below the button, for other ways to sign in. `intro` can be an error. */
export function signInPage({ businessName, title, intro, fields, action, button: label = 'Sign in', after, help }) {
  document.getElementById('toast').classList.remove('show'); // Left over from the page before.
  const error = h('p', { class: 'error', role: 'alert' });
  const button = h('button', { class: 'button primary', type: 'submit' }, label);
  const form = h('form', {
    class: 'sign-in',
    onsubmit: (event) => {
      event.preventDefault();
      busy(button, () => action(Object.fromEntries(new FormData(form))), error);
    },
  }, logo(businessName, 'logo-full'), h('h1', {}, title), h('p', {}, intro instanceof Error ? problemText(intro) : intro), fields, error, button, after && h('div', { class: 'other-ways' }, after), helpLine(help));
  return h('main', { class: 'sign-in-page' }, form);
}
