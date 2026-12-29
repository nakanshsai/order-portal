import { api, ApiError } from './api.js';
import { busy, field, formatDate, formatDay, formatTime, groupBy, h, logo, mrp, plural, productCodes, sayTime, setStatuses, signInPage, slipLines, slipTotals, statusBadge, toast, totalQuantity } from './common.js';
import { open, portal, rememberPortal, settled, showProblem, watch } from './screens.js';
import { createSearch } from './search.js';

const root = document.getElementById('app');
const phone = window.matchMedia('(max-width: 859px)');

let businessName = '';
let signInMessage = '';
let maxQuantity = 0;
let signIn = { email: false, sms: false, password: true };
let retailer = null;
let products = [];
/** When an order placed now is delivered. For someone from the team, also the days they can choose from. */
let delivery = {};
// `requestId` marks one order, so sending it twice counts once. `unsure` is the mark of a try whose answer was lost.
const emptyDraft = () => ({ quantities: new Map(), note: '', requestId: '', unsure: '' });
let draft = emptyDraft();
let canStore = true;
let justSignedIn = false;
/** Shows the slip again after it was changed in another tab. */
let redraw = null;

// ---- The unfinished slip is kept on this device, so closing the page loses nothing ----

const draftKey = () => `slip:${retailer.username.toLowerCase()}`;

function saveDraft() {
  // Any change makes it a different order. Only an unchanged retry reuses the same id.
  draft.requestId = '';
  storeDraft();
}

function storeDraft() {
  try {
    localStorage.setItem(draftKey(), JSON.stringify({ ...draft, quantities: [...draft.quantities] }));
  } catch {
    if (canStore) toast(new ApiError('APP-05', 'This browser can’t save your slip. Keep this page open until you’ve placed the order.'));
    canStore = false;
  }
}

function loadDraft() {
  draft = emptyDraft();
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey()));
    if (saved) draft = { ...draft, ...saved, quantities: new Map(saved.quantities.filter(([, qty]) => Number.isInteger(qty) && qty > 0)) };
  } catch { /* Unreadable: start with an empty slip. */ }
}

/** Whether any shop has an unfinished slip on this device, for when it isn't known yet who is signed in. */
function hasSavedSlip() {
  try {
    return Object.keys(localStorage).some((key) => key.startsWith('slip:') && JSON.parse(localStorage.getItem(key))?.quantities?.length);
  } catch { return false; }
}

// The same shop open in two tabs shares one slip, so an order placed in one can't be placed again from the other.
window.addEventListener('storage', (event) => {
  if (!retailer || event.key !== draftKey()) return;
  loadDraft();
  redraw?.();
});

/** Works without crypto.randomUUID, which browsers only offer on https and localhost. */
function newRequestId() {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

// ---- Pages ----

function header(current) {
  const link = (href, label, key) => h('a', { href, 'aria-current': current === key && 'page' }, label);
  const bar = h('header', { class: 'top' },
    h('div', { class: 'top-inner' },
      h('a', { class: 'brand', href: '#order' }, logo(businessName)),
      h('nav', { 'aria-label': 'Main' }, link('#order', 'New order', 'order'), link('#past', 'Past orders', 'past')),
      h('div', { class: 'who' },
        h('span', {}, retailer.name),
        h('button', { class: 'text-button', type: 'button', onclick: signOut }, retailer.placed_by ? 'Back to admin' : 'Sign out'))));
  return retailer.placed_by ? [bar, h('p', { class: 'ordering-for' }, h('span', {}, 'Ordering for ', h('b', {}, retailer.name), `, as ${retailer.placed_by}`))] : [bar];
}

/** A page's title, with the shop's name as it is in the customer master. */
const pageTitle = (title) => h('div', { class: 'page-title' }, h('h1', {}, title),
  h('p', { class: 'entity' }, h('b', {}, retailer.name), retailer.customer_code && h('span', { class: 'code' }, retailer.customer_code)));

async function signOut(event) {
  await busy(event.currentTarget, async () => {
    await api('/logout', { method: 'POST' });
    if (retailer.placed_by) { location.href = '/admin'; return; }
    showSignIn();
  });
}

// ---- Signing in: with a one-time code once those can be sent, or with a password ----

function showSignIn(message) {
  retailer = null;
  document.body.classList.remove('slip-open');
  if (signIn.email || signIn.sms) askForCode({ message }); else askForPassword({ message });
}

function showForm(page) {
  root.replaceChildren(signInPage({ businessName, title: 'Place your orders', help: portal.help, ...page }));
  root.querySelector('input').focus();
  settled();
}
const otherWay = (label, onclick) => h('button', { class: 'text-button', type: 'button', onclick }, label);

/** Signs in by calling `send`. An owner with several shops picks one, and it's called again with that shop. */
async function enter(send) {
  const result = await send();
  if (result.shops) return showShops(result.shops, (shop) => enter(() => send(shop)));
  ({ retailer } = result);
  loadDraft();
  justSignedIn = true;
  await route();
  justSignedIn = false;
}

function askForPassword({ message, login = '' } = {}) {
  showForm({
    intro: message ?? signInMessage,
    fields: [
      field('Username, email or phone number', h('input', { id: 'username', name: 'username', value: login, required: true, maxlength: 200, autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' })),
      field('Password', h('input', { id: 'password', name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
    ],
    action: ({ username, password }) => enter((shop) => api('/login', { method: 'POST', body: { username, password, shop } })),
    after: (signIn.email || signIn.sms) && otherWay('Send me a code instead', () => askForCode()),
  });
}

function askForCode({ message, contact = '' } = {}) {
  const [label, type, autocomplete] = signIn.email && signIn.sms ? ['Email or phone number', 'text', 'username']
    : signIn.email ? ['Email', 'email', 'email'] : ['Phone number', 'tel', 'tel'];
  showForm({
    intro: message ?? signInMessage,
    fields: [field(label, h('input', { id: 'contact', name: 'contact', type, value: contact, required: true, maxlength: 200, autocomplete, autocapitalize: 'none', spellcheck: 'false' }),
      'We’ll send you a 6-digit code to sign in with.')],
    button: 'Send code',
    action: async (values) => enterCode(values.contact, await api('/login/code', { method: 'POST', body: values })),
    after: signIn.password && otherWay('Use a password instead', () => askForPassword()),
  });
}

function enterCode(contact, { id, wait, minutes }, again = false) {
  const resend = otherWay('', () => busy(resend, async () =>
    enterCode(contact, await api('/login/code', { method: 'POST', body: { contact } }), true)));
  const ready = Date.now() + wait * 1000;
  function countDown() {
    const left = Math.ceil((ready - Date.now()) / 1000);
    resend.disabled = left > 0;
    resend.textContent = left > 0 ? `Send another code (${left})` : 'Send another code';
    if (left > 0) setTimeout(() => { if (resend.isConnected) countDown(); }, 1000);
  }
  showForm({
    title: 'Enter your code',
    intro: `${again ? 'Another code' : 'A code'} is on its way to ${contact}, if it’s registered with ${businessName}. ${again ? 'Use the newest one. It' : 'It'} works for ${minutes} minutes.`,
    fields: [field('6-digit code', h('input', { id: 'code', name: 'code', class: 'one-time', required: true, inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '\\s*([0-9]\\s*){6}', title: 'The 6 digits from the message', maxlength: 12 }))],
    action: ({ code }) => enter((shop) => api('/login/code/check', { method: 'POST', body: { id, code, shop } })),
    after: [resend, otherWay(signIn.email && signIn.sms ? 'Use a different email or phone' : signIn.email ? 'Use a different email' : 'Use a different number', () => askForCode({ contact }))],
  });
  countDown();
}

function showShops(shops, choose) {
  const error = h('p', { class: 'error', role: 'alert' });
  root.replaceChildren(h('main', { class: 'sign-in-page' }, h('div', { class: 'sign-in' },
    logo(businessName, 'logo-full'),
    h('h1', { tabindex: -1 }, 'Which shop is this order for?'),
    h('ul', { class: 'shops' }, shops.map((shop) => {
      const button = h('button', { class: 'shop', type: 'button', onclick: () => busy(button, () => choose(shop.id), error) },
        h('b', {}, shop.name), h('span', { class: 'sub' }, [shop.customer_code, shop.address].filter(Boolean).join(', ')));
      return h('li', {}, button);
    })), error)));
  root.querySelector('h1').focus();
  settled();
}

function pageError(error, carryOn = route) {
  redraw = null;
  if (error.status === 401) {
    // The server accepted the sign-in, but the browser didn't keep it.
    if (justSignedIn) return showSignIn(new ApiError('SIGN-12', 'Your browser isn’t keeping you signed in. Allow cookies for this site in its settings, then sign in again.'));
    return showSignIn(new ApiError('SIGN-01', 'You’ve been signed out. Sign in to continue. Your slip is saved on this device.'));
  }
  const slip = retailer ? draft.quantities.size : hasSavedSlip();
  return showProblem(error, { carryOn, extra: slip ? 'Your slip is saved on this device.' : '' });
}

async function route() {
  try {
    if (location.hash === '#past') await showPast();
    else await showOrder();
    window.scrollTo(0, 0);
    settled();
  } catch (error) {
    await pageError(error);
  }
}

/** The names, limits and ways to sign in, which the admin can change at any time. */
async function loadConfig() {
  const config = await api('/config');
  ({ signInMessage, maxQuantity, signIn } = config);
  businessName = config.businessName || 'Orders';
  setStatuses(config.statuses);
  rememberPortal(config);
  document.title = businessName;
}

/** The products that can be ordered now. Notices if another shop has signed in on this browser meanwhile. */
async function loadProducts() {
  const [answer] = await Promise.all([api('/products'), loadConfig()]);
  const changed = answer.retailer.id !== retailer.id;
  ({ retailer, delivery } = answer);
  if (changed) loadDraft();
  return answer.products;
}

async function showOrder() {
  products = await loadProducts();
  const available = new Set(products.map((p) => p.id));
  for (const id of draft.quantities.keys()) if (!available.has(id)) draft.quantities.delete(id);

  const byTeam = Boolean(retailer.placed_by);
  const deliveryNote = h('p', { class: 'notice delivery', role: 'status' });
  const deliveryLine = h('p', { class: 'slip-delivery' });
  const dayBox = h('input', { id: 'delivery-day', type: 'date', required: true, onchange: () => drawDelivery() });
  const chosenDay = () => (byTeam ? dayBox.value : delivery.date);

  /** Says when this order will be delivered, on the page and on the slip. */
  function drawDelivery() {
    const { date, cutoff, late, closed } = delivery;
    deliveryNote.classList.toggle('warning', Boolean(late));
    deliveryNote.classList.toggle('info', !late);
    if (byTeam) {
      dayBox.min = delivery.from;
      dayBox.max = delivery.to;
      dayBox.value ||= date;
      const day = dayBox.value;
      const off = !delivery.days.includes(new Date(`${day}T00:00:00Z`).getUTCDay());
      deliveryNote.replaceChildren('For delivery on ', h('b', {}, formatDay(day)), off ? '. There are no deliveries that day, so choose another on the slip.' : '. The cut-off doesn’t apply to you. You can change the day on the slip.');
      return;
    }
    const time = cutoff && sayTime(cutoff);
    deliveryNote.replaceChildren(...(closed ? [`Ordering closed at ${time} today. You can fill in your slip now and place it tomorrow. For an urgent order, contact our sales team.`]
      : late ? [`It’s past ${time}, so orders placed now are delivered on `, h('b', {}, formatDay(date)), '. For anything sooner, contact our sales team.']
        : [cutoff ? `Order before ${time} for delivery on ` : 'For delivery on ', h('b', {}, formatDay(date)), '.']));
    deliveryLine.replaceChildren(closed ? `Ordering closed at ${time}` : 'Delivery on ', closed ? '' : h('b', {}, formatDay(date)));
  }

  const inputs = new Map();
  const slip = h('aside', { class: 'slip-panel', 'aria-label': 'Order slip' });
  const barText = h('span');
  const openButton = h('button', { class: 'button primary', type: 'button', onclick: () => toggleSlip(true) }, 'Review order');
  const bar = h('div', { class: 'order-bar' }, barText, openButton);

  function setQuantity(id, value, { fromInput = false } = {}) {
    const qty = Math.min(Math.max(value, 0), maxQuantity);
    if (value > maxQuantity) toast(new ApiError('ORD-03', `You can order at most ${maxQuantity.toLocaleString('en-IN')} of one product.`));
    if (qty) draft.quantities.set(id, qty);
    else draft.quantities.delete(id);
    const input = inputs.get(id);
    if (!fromInput || value > maxQuantity) input.value = qty || '';
    input.closest('.product').classList.toggle('chosen', qty > 0);
    saveDraft();
    drawSlip();
  }

  function productRow(product) {
    const qty = draft.quantities.get(product.id);
    const change = (step) => () => setQuantity(product.id, (draft.quantities.get(product.id) ?? 0) + step);
    const input = h('input', {
      class: 'qty', inputmode: 'numeric', autocomplete: 'off', maxlength: String(maxQuantity).length, placeholder: '0',
      'aria-label': `Quantity of ${product.name}`, value: qty ? String(qty) : '',
      onfocus: () => input.select(),
      oninput: () => {
        input.value = input.value.replace(/\D/g, '');
        setQuantity(product.id, Number(input.value), { fromInput: true });
      },
      onblur: () => { input.value = draft.quantities.get(product.id) ?? ''; },
      onkeydown: (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const visible = [...inputs.values()].filter((other) => other.offsetParent);
        visible[visible.indexOf(input) + (event.shiftKey ? -1 : 1)]?.focus();
      },
    });
    inputs.set(product.id, input);
    const row = h('li', { class: `product${qty ? ' chosen' : ''}` },
      h('div', { class: 'product-text' },
        h('span', { class: 'product-name' }, product.name),
        h('span', { class: 'product-meta' }, productCodes(product).map((code) => h('span', { class: 'code' }, code)),
          [!product.name.toLowerCase().includes(product.brand.toLowerCase()) && product.brand, product.pack_size, mrp(product), product.unit]
            .map((fact) => fact && h('span', {}, fact)))),
      h('div', { class: 'stepper' },
        h('button', { type: 'button', 'aria-label': `One less ${product.name}`, onclick: change(-1) }, '−'),
        input,
        h('button', { type: 'button', 'aria-label': `One more ${product.name}`, onclick: change(1) }, '+')));
    rows.set(product.id, row);
    return row;
  }

  const rows = new Map();
  const groups = [...groupBy(products, (p) => p.category || 'Other products')].map(([name, list]) =>
    h('section', { class: 'group' }, h('h2', {}, name), h('ul', { class: 'products' }, list.map(productRow))));
  const finder = productFinder(products, {
    show(found) {
      const ids = new Set(found.map((p) => p.id));
      for (const [id, row] of rows) row.hidden = !ids.has(id);
      for (const group of groups) group.hidden = !group.querySelector('.product:not([hidden])');
    },
    pick: (product) => { inputs.get(product.id).focus(); rows.get(product.id).scrollIntoView({ block: 'center' }); },
  });

  const note = h('textarea', { id: 'note', rows: 2, maxlength: 500, value: draft.note,
    oninput: () => { draft.note = note.value; saveDraft(); } });
  const error = h('p', { class: 'error', role: 'alert' });
  const lines = h('div');
  const total = h('div');
  const place = h('button', { class: 'button primary', type: 'button', onclick: () => busy(place, placeOrder, error).then(() => { if (place.isConnected) drawSlip(); }) }, 'Place order');
  const back = () => h('button', { class: 'text-button slip-close', type: 'button', onclick: () => toggleSlip(false) }, 'Back to products');

  function drawSlip() {
    if (!form.isConnected) { // Typing again after placing an order starts the next slip.
      note.value = draft.note;
      slip.replaceChildren(form);
    }
    const chosen = products.filter((p) => draft.quantities.has(p.id)).map((p) => ({ ...p, qty: draft.quantities.get(p.id) }));
    lines.replaceChildren(chosen.length ? slipLines(chosen)
      : h('p', { class: 'slip-empty' }, 'Enter a quantity next to any product and it appears here.'));
    total.replaceChildren(chosen.length ? slipTotals(chosen) : '');
    place.disabled = !chosen.length;
    barText.textContent = chosen.length ? `${plural(chosen.length, 'SKU')}, total quantity ${totalQuantity(chosen).toLocaleString('en-IN')}` : 'No products added yet';
    openButton.disabled = !chosen.length;
  }

  function toggleSlip(open) {
    document.body.classList.toggle('slip-open', open);
    for (const part of root.querySelectorAll('.top, .catalogue, .order-bar')) part.inert = open && phone.matches;
    if (open) slip.querySelector('h2').focus();
    else if (phone.matches) openButton.focus();
  }
  slip.addEventListener('keydown', (event) => { if (event.key === 'Escape' && phone.matches) toggleSlip(false); });

  redraw = () => {
    for (const [id, input] of inputs) {
      const qty = draft.quantities.get(id);
      input.value = qty ?? '';
      input.closest('.product')?.classList.toggle('chosen', Boolean(qty));
    }
    if (form.isConnected) {
      note.value = draft.note;
      drawSlip();
    }
  };

  async function placeOrder() {
    draft.requestId ||= newRequestId();
    storeDraft();
    const wasOffline = navigator.onLine === false;
    const locked = [root.querySelector('.catalogue'), form];
    for (const part of locked) part.inert = true;
    const items = [...draft.quantities].map(([productId, qty]) => ({ productId, qty }));
    try {
      const { order, copyTo } = await api('/orders', { method: 'POST', repeat: true, body: {
        requestId: draft.requestId, shop: retailer.id, note: draft.note, items, delivery: chosenDay(),
        earlier: draft.unsure && draft.unsure !== draft.requestId ? draft.unsure : undefined,
      } });
      draft = emptyDraft();
      storeDraft();
      showPlaced(order, copyTo);
    } catch (problem) {
      if (problem.status === 401) return showSignIn(new ApiError('SIGN-01', 'You’ve been signed out. Sign in and place the order again. Your slip is saved.'));
      if (problem.code === 'NET-01' && wasOffline) {
        throw new ApiError('NET-01', 'No internet, so the order wasn’t sent. Your slip is saved. Place the order when you’re back online.');
      }
      if (problem.connection || problem.status >= 500) {
        // It may or may not have arrived. Sending the same slip again is safe, and a changed one is checked against it.
        draft.unsure = draft.requestId;
        storeDraft();
        throw new ApiError(problem.code, `We couldn’t confirm your order. ${problem.status ? 'Wait a minute, then press Place order once more.' : 'Press Place order once more when your connection is better.'} It won’t be counted twice.`, { status: problem.status, body: problem.body });
      }
      if (problem.body?.delivery) { // The cut-off passed, or the day changed, while the slip was open.
        ({ delivery } = problem.body);
        drawDelivery();
      }
      if (problem.code === 'ORD-07') {
        draft.unsure = '';
        storeDraft();
      }
      for (const id of problem.body?.unavailable ?? []) {
        if (!rows.has(id)) continue;
        setQuantity(id, 0);
        rows.get(id).remove();
        inputs.delete(id);
        rows.delete(id);
        products = products.filter((p) => p.id !== id);
      }
      throw problem;
    } finally {
      for (const part of locked) part.inert = part !== form && document.body.classList.contains('slip-open') && phone.matches;
    }
  }

  function showPlaced(order, copyTo) {
    for (const input of inputs.values()) {
      input.value = '';
      input.closest('.product').classList.remove('chosen');
    }
    slip.replaceChildren(h('div', { class: 'slip placed' },
      h('div', { class: 'slip-head' },
        h('h2', { tabindex: -1 }, 'Order placed'), h('p', { class: 'serial' }, String(order.number))),
      h('p', { class: 'slip-meta' }, `${retailer.name}, ${formatDate(order.created_at)}, ${formatTime(order.created_at)}`),
      order.delivery_date && h('p', { class: 'slip-delivery' }, 'Delivery on ', h('b', {}, formatDay(order.delivery_date))),
      slipLines(order.items), slipTotals(order.items),
      order.note && h('p', { class: 'slip-note' }, order.note),
      copyTo && h('p', {}, `We’ll email a copy to ${copyTo}.`),
      h('button', { class: 'button primary', type: 'button', onclick: () => { toggleSlip(false); showOrder().catch(pageError); } }, 'Start a new order')));
    barText.textContent = `Order ${order.number} placed`;
    slip.querySelector('h2').focus();
  }

  const form = h('div', { class: 'slip' },
    h('div', { class: 'slip-head' }, h('h2', { tabindex: -1 }, 'Order slip'), back()),
    h('p', { class: 'slip-meta' }, `${retailer.name}, ${formatDate(new Date())}`),
    byTeam ? field('Delivery day', dayBox) : deliveryLine,
    lines, total,
    field('Note for this order (optional)', note), error, place);
  slip.append(form);

  document.body.classList.remove('slip-open');
  drawDelivery();
  root.replaceChildren(...header('order'),
    h('main', { class: 'order-page' },
      h('div', { class: 'catalogue' },
        pageTitle('New order'), deliveryNote,
        products.length ? [finder, groups] : h('p', { class: 'empty' }, 'No products are listed yet. Contact your supplier to have them added.')),
      slip),
    products.length ? bar : '');
  drawSlip();
}

/**
 * The search box with suggestions, and the brand and category lists. Calls `show` with the products
 * that fit, and `pick` when someone chooses a product from the suggestions.
 */
function productFinder(list, { show, pick }) {
  const search = createSearch(list);
  /** A list to narrow the products by, or nothing when there's only one to choose from. */
  function chooser(key, label, all) {
    const choices = [...groupBy(list.filter((p) => p[key]), (p) => p[key])]
      .map(([name, items]) => ({ name, count: items.length })).sort((a, b) => a.name.localeCompare(b.name));
    const select = h('select', { id: `only-${key}`, onchange: () => apply() },
      h('option', { value: '' }, all), choices.map((c) => h('option', { value: c.name }, `${c.name} (${c.count})`)));
    const find = createSearch(choices.map((c) => ({ ...c, select, about: `${label}, ${plural(c.count, 'product')}` })), [['name', 1]]);
    return { key, select, find, element: choices.length > 1 && field(label, select) };
  }
  const choosers = [chooser('brand', 'Brand', 'All brands'), chooser('category', 'Category', 'All categories')];

  const box = h('input', {
    type: 'search', class: 'search', role: 'combobox', placeholder: 'Name, brand, category or code', 'aria-label': 'Search products',
    'aria-autocomplete': 'list', 'aria-controls': 'suggestions', 'aria-expanded': 'false', autocomplete: 'off', spellcheck: 'false',
    onfocus: () => box.select(),
    oninput: () => { apply(); suggest(); },
    onblur: () => close(),
    onkeydown: (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (options.hidden) suggest();
        move(event.key === 'ArrowDown' ? 1 : -1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (active) active.click(); else close();
      } else if (event.key === 'Escape' && !options.hidden) {
        event.preventDefault(); // The first press closes the suggestions. The next one clears the box.
        close();
      }
    },
  });
  const options = h('ul', { class: 'suggestions', id: 'suggestions', role: 'listbox', 'aria-label': 'Suggestions', hidden: true });
  let active = null;

  const found = h('p', { class: 'found', role: 'status' });
  const clear = h('button', { class: 'text-button', type: 'button', onclick: () => {
    box.value = '';
    for (const { select } of choosers) select.value = '';
    apply();
    box.focus();
  } }, 'Show all products');

  const fits = (typed) => search(typed).filter((p) => choosers.every(({ key, select }) => !select.value || p[key] === select.value));

  function apply() {
    const products = fits(box.value);
    const narrowed = Boolean(box.value.trim() || choosers.some(({ select }) => select.value));
    show(products);
    clear.hidden = !narrowed;
    found.textContent = !narrowed ? plural(list.length, 'product')
      : products.length ? `${products.length.toLocaleString('en-IN')} of ${plural(list.length, 'product')}`
        : 'No products fit. Check the spelling, or try fewer words.';
  }

  function close() {
    options.hidden = true;
    active = null;
    box.setAttribute('aria-expanded', 'false');
    box.removeAttribute('aria-activedescendant');
  }

  function move(step) {
    const all = [...options.children];
    if (!all.length) return;
    active?.removeAttribute('aria-selected');
    active = all[(all.indexOf(active) + step + (active || step > 0 ? 0 : 1) + all.length) % all.length];
    active.setAttribute('aria-selected', 'true');
    active.scrollIntoView({ block: 'nearest' });
    box.setAttribute('aria-activedescendant', active.id);
  }

  function suggest() {
    close();
    if (!box.value.trim()) return;
    const option = (name, about, choose) => h('li', { role: 'option',
      onmousedown: (event) => event.preventDefault(), // Keeps the box focused, so the list is still there for the click.
      onclick: () => { close(); choose(); } }, h('span', {}, name), h('span', { class: 'sub' }, about));
    const narrower = choosers.flatMap(({ select, find }) => (select.value || !select.closest('.field') ? [] : find(box.value).slice(0, 2)));
    options.replaceChildren(
      ...narrower.map(({ name, about, select }) => option(name, about, () => { select.value = name; box.value = ''; apply(); })),
      ...fits(box.value).slice(0, 6).map((p) => option(p.name, [...productCodes(p), p.pack_size, mrp(p)].filter(Boolean).join(', '), () => pick(p))));
    [...options.children].forEach((item, index) => { item.id = `suggestion-${index}`; });
    options.hidden = !options.children.length;
    box.setAttribute('aria-expanded', String(!options.hidden));
  }

  apply();
  return [
    h('div', { class: 'finder' }, box, options),
    h('div', { class: 'narrow' }, choosers.map(({ element }) => element)),
    h('div', { class: 'found-row' }, found, clear),
  ];
}

async function showPast() {
  const [{ orders }, current] = await Promise.all([api('/orders'), loadProducts()]);
  document.body.classList.remove('slip-open');
  redraw = null;
  const available = new Set(current.map((p) => p.id));

  function orderAgain(order) {
    if (draft.quantities.size && !confirm('Replace what’s on your current slip with this order?')) return;
    const items = order.items.filter((item) => available.has(item.product_id));
    if (!items.length) return toast(new ApiError('ORD-04', `Nothing from order ${order.number} can be ordered any more.`));
    draft.quantities = new Map(items.map((item) => [item.product_id, Math.min(item.qty, maxQuantity)]));
    saveDraft();
    const gone = order.items.length - items.length;
    if (gone) toast(`${plural(gone, 'product')} from order ${order.number} ${gone === 1 ? 'is' : 'are'} no longer available.`, 'warning');
    location.hash = '#order';
  }

  root.replaceChildren(...header('past'), h('main', { class: 'page' },
    pageTitle('Past orders'),
    orders.length
      ? h('div', { class: 'past-list' }, orders.map((order, index) =>
        h('details', { class: 'past', open: index === 0 },
          h('summary', {},
            h('span', { class: 'serial' }, String(order.number)),
            h('span', { class: 'past-when' }, `${formatDate(order.created_at)}, ${formatTime(order.created_at)}`),
            statusBadge(order.status)),
          (order.delivery_date || order.placed_by) && h('p', { class: 'slip-delivery' }, [order.delivery_date && `Delivery on ${formatDay(order.delivery_date)}`, order.placed_by && `placed by ${order.placed_by}`].filter(Boolean).join(', ')),
          slipLines(order.items), slipTotals(order.items),
          order.note && h('p', { class: 'slip-note' }, order.note),
          h('button', { class: 'button', type: 'button', onclick: () => orderAgain(order) }, 'Order again'))))
      : h('p', { class: 'empty' }, 'Orders you place are listed here. ', h('a', { href: '#order' }, 'Place your first order'))));
}

// ---- Start ----

async function start() {
  try {
    await loadConfig();
    ({ retailer } = await api('/me'));
    loadDraft();
  } catch (error) {
    if (error.status === 401) return showSignIn();
    return pageError(error, start);
  }
  await route();
}

window.addEventListener('hashchange', () => { if (retailer) route(); });
watch('You can keep filling in your slip. It’s saved on this device.');
open(start);
