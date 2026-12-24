import { api, busy, field, formatDate, formatTime, h, logo, plural, setStatuses, signInPage, slipLines, statusBadge, toast } from './common.js';

const root = document.getElementById('app');
const phone = window.matchMedia('(max-width: 859px)');

let businessName = '';
let signInMessage = '';
let maxQuantity = 0;
let retailer = null;
let products = [];
let draft = { quantities: new Map(), note: '', requestId: '' };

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
  } catch { /* Private browsing: the slip just won't survive a reload. */ }
}

function loadDraft() {
  draft = { quantities: new Map(), note: '', requestId: '' };
  try {
    const saved = JSON.parse(localStorage.getItem(draftKey()));
    if (saved) draft = { ...saved, quantities: new Map(saved.quantities) };
  } catch { /* Unreadable: start with an empty slip. */ }
}

/** Works without crypto.randomUUID, which browsers only offer on https and localhost. */
function newRequestId() {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

// ---- Pages ----

function header(current) {
  const link = (href, label, key) => h('a', { href, 'aria-current': current === key && 'page' }, label);
  return h('header', { class: 'top' },
    h('div', { class: 'top-inner' },
      h('a', { class: 'brand', href: '#order' }, logo(businessName)),
      h('nav', { 'aria-label': 'Main' }, link('#order', 'New order', 'order'), link('#past', 'Past orders', 'past')),
      h('div', { class: 'who' },
        h('span', {}, retailer.name),
        h('button', { class: 'text-button', type: 'button', onclick: signOut }, 'Sign out'))));
}

async function signOut(event) {
  await busy(event.currentTarget, async () => {
    await api('/logout', { method: 'POST' });
    showSignIn();
  });
}

function showSignIn(message) {
  retailer = null;
  document.body.classList.remove('slip-open');
  root.replaceChildren(signInPage({
    businessName,
    title: 'Place your orders',
    intro: message ?? signInMessage,
    fields: [
      field('Username', h('input', { id: 'username', name: 'username', required: true, autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' })),
      field('Password', h('input', { id: 'password', name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
    ],
    action: async ({ username, password }) => {
      ({ retailer } = await api('/login', { method: 'POST', body: { username, password } }));
      loadDraft();
      await route();
    },
  }));
  document.getElementById('username').focus();
}

function pageError(error) {
  if (error.status === 401) return showSignIn('You’ve been signed out. Sign in to continue. Your slip is saved on this device.');
  root.replaceChildren(retailer ? header() : '', h('main', { class: 'page' },
    h('p', { class: 'error' }, error.message),
    h('button', { class: 'button', type: 'button', onclick: () => location.reload() }, 'Try again')));
}

async function route() {
  try {
    if (location.hash === '#past') await showPast();
    else await showOrder();
    window.scrollTo(0, 0);
  } catch (error) {
    pageError(error);
  }
}

async function showOrder() {
  ({ products } = await api('/products'));
  const available = new Set(products.map((p) => p.id));
  for (const id of draft.quantities.keys()) if (!available.has(id)) draft.quantities.delete(id);

  const inputs = new Map();
  const slip = h('aside', { class: 'slip-panel', 'aria-label': 'Order slip' });
  const barText = h('span');
  const openButton = h('button', { class: 'button primary', type: 'button', onclick: () => toggleSlip(true) }, 'Review order');
  const bar = h('div', { class: 'order-bar' }, barText, openButton);

  function setQuantity(id, value, { fromInput = false } = {}) {
    const qty = Math.min(Math.max(value, 0), maxQuantity);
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
        h('span', { class: 'product-meta' }, h('span', { class: 'code' }, product.sku), product.unit && h('span', {}, product.unit))),
      h('div', { class: 'stepper' },
        h('button', { type: 'button', 'aria-label': `One less ${product.name}`, onclick: change(-1) }, '−'),
        input,
        h('button', { type: 'button', 'aria-label': `One more ${product.name}`, onclick: change(1) }, '+')));
    row.dataset.search = `${product.name} ${product.sku} ${product.category}`.toLowerCase();
    return row;
  }

  const groups = [...Map.groupBy(products, (p) => p.category || 'Other products')].map(([name, list]) =>
    h('section', { class: 'group' }, h('h2', {}, name), h('ul', { class: 'products' }, list.map(productRow))));
  const nothing = h('p', { class: 'empty', hidden: true });

  function search(event) {
    const words = event.target.value.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    for (const group of groups) {
      let any = false;
      for (const row of group.querySelectorAll('.product')) {
        row.hidden = !words.every((word) => row.dataset.search.includes(word));
        any ||= !row.hidden;
      }
      group.hidden = !any;
      if (any) shown += 1;
    }
    nothing.hidden = shown > 0;
    nothing.textContent = `No product matches “${event.target.value.trim()}”. Try part of the name or the SKU code.`;
  }

  const note = h('textarea', { id: 'note', rows: 2, maxlength: 500, value: draft.note,
    oninput: () => { draft.note = note.value; saveDraft(); } });
  const error = h('p', { class: 'error', role: 'alert' });
  const lines = h('div');
  const total = h('p', { class: 'slip-total' });
  const place = h('button', { class: 'button primary', type: 'button', onclick: () => busy(place, placeOrder, error).then(() => { if (place.isConnected) drawSlip(); }) }, 'Place order');
  const back = () => h('button', { class: 'text-button slip-close', type: 'button', onclick: () => toggleSlip(false) }, 'Back to products');

  function drawSlip() {
    if (!form.isConnected) { // Typing again after placing an order starts the next slip.
      note.value = draft.note;
      slip.replaceChildren(form);
    }
    const chosen = products.filter((p) => draft.quantities.has(p.id)).map((p) => ({ ...p, qty: draft.quantities.get(p.id) }));
    const units = chosen.reduce((sum, item) => sum + item.qty, 0);
    const summary = `${plural(chosen.length, 'product')}, total quantity ${units.toLocaleString('en-IN')}`;
    lines.replaceChildren(chosen.length ? slipLines(chosen)
      : h('p', { class: 'slip-empty' }, 'Enter a quantity next to any product and it appears here.'));
    total.textContent = chosen.length ? summary : '';
    place.disabled = !chosen.length;
    barText.textContent = chosen.length ? summary : 'No products added yet';
    openButton.disabled = !chosen.length;
  }

  function toggleSlip(open) {
    document.body.classList.toggle('slip-open', open);
    for (const part of root.querySelectorAll('.top, .catalogue, .order-bar')) part.inert = open && phone.matches;
    if (open) slip.querySelector('h2').focus();
    else if (phone.matches) openButton.focus();
  }
  slip.addEventListener('keydown', (event) => { if (event.key === 'Escape' && phone.matches) toggleSlip(false); });

  async function placeOrder() {
    draft.requestId ||= newRequestId();
    storeDraft();
    const locked = [root.querySelector('.catalogue'), form];
    for (const part of locked) part.inert = true;
    const items = [...draft.quantities].map(([productId, qty]) => ({ productId, qty }));
    try {
      const { order, copyTo } = await api('/orders', { method: 'POST', body: { requestId: draft.requestId, note: draft.note, items } });
      draft = { quantities: new Map(), note: '', requestId: '' };
      storeDraft();
      showPlaced(order, copyTo);
    } catch (problem) {
      if (problem.status === 401) return showSignIn('You’ve been signed out. Sign in and place the order again. Your slip is saved.');
      for (const id of problem.body?.unavailable ?? []) {
        setQuantity(id, 0);
        inputs.get(id).closest('.product').remove();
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
      slipLines(order.items),
      order.note && h('p', { class: 'slip-note' }, order.note),
      copyTo && h('p', {}, `We’ll email a copy to ${copyTo}.`),
      h('button', { class: 'button primary', type: 'button', onclick: () => { toggleSlip(false); showOrder().catch(pageError); } }, 'Start a new order')));
    barText.textContent = `Order ${order.number} placed`;
    slip.querySelector('h2').focus();
  }

  const form = h('div', { class: 'slip' },
    h('div', { class: 'slip-head' }, h('h2', { tabindex: -1 }, 'Order slip'), back()),
    h('p', { class: 'slip-meta' }, `${retailer.name}, ${formatDate(new Date())}`),
    lines, total,
    field('Note for this order (optional)', note), error, place);
  slip.append(form);

  document.body.classList.remove('slip-open');
  root.replaceChildren(header('order'),
    h('main', { class: 'order-page' },
      h('div', { class: 'catalogue' },
        h('div', { class: 'catalogue-head' },
          h('h1', {}, 'New order'),
          products.length > 0 && h('input', { type: 'search', class: 'search', placeholder: 'Search products', 'aria-label': 'Search products', oninput: search })),
        products.length ? [groups, nothing] : h('p', { class: 'empty' }, 'No products are listed yet. Contact your supplier to have them added.')),
      slip),
    products.length ? bar : '');
  drawSlip();
}

async function showPast() {
  document.body.classList.remove('slip-open');
  const [{ orders }, current] = await Promise.all([api('/orders'), api('/products')]);
  const available = new Set(current.products.map((p) => p.id));

  function orderAgain(order) {
    if (draft.quantities.size && !confirm('Replace what’s on your current slip with this order?')) return;
    const items = order.items.filter((item) => available.has(item.product_id));
    draft.quantities = new Map(items.map((item) => [item.product_id, item.qty]));
    saveDraft();
    const gone = order.items.length - items.length;
    if (gone) toast(`${plural(gone, 'product')} from order ${order.number} ${gone === 1 ? 'is' : 'are'} no longer available.`, 'warning');
    location.hash = '#order';
  }

  root.replaceChildren(header('past'), h('main', { class: 'page' },
    h('h1', {}, 'Past orders'),
    orders.length
      ? h('div', { class: 'past-list' }, orders.map((order, index) =>
        h('details', { class: 'past', open: index === 0 },
          h('summary', {},
            h('span', { class: 'serial' }, String(order.number)),
            h('span', { class: 'past-when' }, `${formatDate(order.created_at)}, ${formatTime(order.created_at)}`),
            statusBadge(order.status)),
          slipLines(order.items),
          order.note && h('p', { class: 'slip-note' }, order.note),
          h('button', { class: 'button', type: 'button', onclick: () => orderAgain(order) }, 'Order again'))))
      : h('p', { class: 'empty' }, 'Orders you place are listed here. ', h('a', { href: '#order' }, 'Place your first order'))));
}

// ---- Start ----

window.addEventListener('hashchange', () => { if (retailer) route(); });
try {
  const config = await api('/config');
  ({ signInMessage, maxQuantity } = config);
  businessName = config.businessName || 'Orders';
  setStatuses(config.statuses);
  document.title = businessName;
  ({ retailer } = await api('/me'));
  loadDraft();
  await route();
} catch (error) {
  if (error.status === 401) showSignIn();
  else pageError(error);
}
