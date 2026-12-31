import { api, ApiError, crashed } from './api.js';
import { badge, busy, field, formatDate, formatDay, formatTime, groupBy, h, logo, mrp, plural, problemText, productCode, setStatuses, signInPage, slipLines, slipTotals, STATUS, toast } from './common.js';
import { ERRORS, GROUPS } from './errors.js';
import { randomPassword } from './password.js';
import { readList } from './read-list.js';
import { open as openPage, rememberPortal, settled, showProblem, watch } from './screens.js';
import { createSearch } from './search.js';

const root = document.getElementById('app');
const MAIL = { sent: 'Emailed', pending: 'Sending email', sending: 'Sending email', failed: 'Email failed', preview: 'Saved, not sent' };
const MAIL_TONE = { sent: 'success', failed: 'failed', preview: 'muted' };
const mailBadge = (status) => badge(MAIL_TONE[status] ?? 'info', MAIL[status]);
const NO_FILTERS = { delivery: '', from: '', to: '', source: '', retailer: '', status: '', email: '', upload: '' };
const filters = { ...NO_FILTERS };

let businessName = '';
let setup = { needed: false };
let account = { emailMode: '', failedEmails: 0, failedCodes: { count: 0, error: '' }, signIn: {}, today: '', nextDelivery: '', plants: [], user: { name: '', role: '' } };
let totalsDate = '';
let totalsBy = 'order';
let justSignedIn = false;
let uploadKind = '';

// ---- Shared pieces ----

/** The main admin can do everything. Sales can't change settings or delete. The warehouse handles orders. */
const isAdmin = () => account.user.role === 'admin';
const isSales = () => isAdmin() || account.user.role === 'sales';
const ROLES = { sales: 'Sales manager', warehouse: 'Warehouse' };
const PAGES = { orders: () => true, upload: isSales, totals: () => true, products: isSales, sos: isSales, retailers: isSales, emails: isAdmin, settings: isAdmin, help: isAdmin };

const warning = h('div', { role: 'status' });
const codeMark = (code) => h('span', { class: 'error-code' }, code);

/** Shown on every admin page while a new order's email hasn't reached you, or sign-in codes aren't going out. */
function drawWarning() {
  const count = isSales() ? account.failedEmails : 0;
  const codes = isAdmin() ? account.failedCodes : { count: 0 };
  warning.replaceChildren(codes.count ? h('div', { class: 'notice alert failed' },
    h('p', {}, h('b', {}, `${plural(codes.count, 'sign-in code')} couldn’t be sent today.`), ` ${codes.error} `, codeMark('CODE-10')),
    h('a', { class: 'button', href: '#settings' }, 'Open settings')) : '',
  count ? h('div', { class: 'notice alert failed' },
    h('p', {}, h('b', {}, `The email for ${plural(count, 'new order')} failed.`),
      ` ${count === 1 ? 'The order is' : 'The orders are'} saved here. The portal keeps retrying for three days. `, codeMark('MAIL-04')),
    h('button', { class: 'button', type: 'button', onclick: () => {
      Object.assign(filters, NO_FILTERS, { status: 'new', email: 'failed' });
      if (location.hash === '#orders') route(); else location.hash = '#orders';
    } }, count === 1 ? 'Show order' : 'Show orders')) : '');
}

async function refreshAccount() {
  account = await api('/admin/me');
  drawWarning();
}

function layout(current, ...content) {
  const link = (key, label) => PAGES[key]() && h('a', { href: `#${key}`, 'aria-current': current === key && 'page' }, label);
  root.replaceChildren(
    h('header', { class: 'top' }, h('div', { class: 'top-inner' },
      h('a', { class: 'brand', href: '#orders' }, logo(businessName)),
      h('nav', { 'aria-label': 'Main' },
        link('orders', 'Orders'), link('upload', 'Upload'), link('totals', 'Totals'), link('products', 'Products'), link('retailers', 'Retailers'), link('emails', 'Emails')),
      h('div', { class: 'who' },
        !isAdmin() && h('span', {}, account.user.name),
        isAdmin() && h('a', { class: 'text-button', href: '#help', 'aria-current': current === 'help' && 'page' }, 'Help'),
        isAdmin() && h('a', { class: 'text-button', href: '#settings', 'aria-current': current === 'settings' && 'page' }, 'Settings'), h('button', {
        class: 'text-button', type: 'button',
        onclick: (event) => busy(event.currentTarget, async () => { await api('/admin/logout', { method: 'POST' }); showSignIn(); }),
      }, 'Sign out')))),
    h('main', { class: 'page' }, warning, ...content));
}

function openDialog(content, label) {
  const dialog = h('dialog', { 'aria-label': label, onclose: () => dialog.remove() }, content);
  // Without fields to fill in, start at the title. Otherwise a long one opens scrolled down to its Close button.
  if (!content.matches('form')) {
    const title = content.querySelector('h2');
    title.tabIndex = -1;
    title.autofocus = true;
  }
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** A button that downloads a list. If that fails it says why, instead of saving the error as the file. */
function downloadButton(label, path, name) {
  const button = h('button', { class: 'button', type: 'button', onclick: () => busy(button, async () => {
    const link = h('a', { href: URL.createObjectURL(await api(path(), { file: 'text/csv' })), download: name });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }) }, label);
  return button;
}

/** A form in a dialog. It closes only after `save` succeeds. `remove` adds a Delete button. */
function formDialog({ title, fields, action, save, remove, danger }) {
  const error = h('p', { class: 'error', role: 'alert' });
  const button = h('button', { class: `button primary${danger ? ' danger' : ''}`, type: 'submit' }, action);
  let typed = false;
  let outOfDate = false;
  const form = h('form', {
    class: 'sheet',
    oninput: () => { typed = true; },
    onsubmit: (event) => {
      event.preventDefault();
      busy(button, async () => {
        const values = Object.fromEntries(new FormData(form));
        for (const box of form.querySelectorAll('[type=checkbox]')) values[box.name] = box.checked;
        let after;
        try {
          after = await save(values);
        } catch (problem) {
          // Changed or deleted by someone else: the list behind this is old too.
          if (problem.status === 409 || problem.status === 404) outOfDate = true;
          throw problem;
        }
        outOfDate = false;
        dialog.close();
        await route();
        after?.();
      }, error);
    },
  }, h('h2', {}, title), fields, error,
  h('div', { class: 'actions' },
    remove && h('button', { class: 'text-button danger first', type: 'button', onclick: () => { dialog.close(); remove(); } }, 'Delete'),
    h('button', { class: 'button', type: 'button', onclick: () => dialog.close() }, 'Cancel'), button));
  const dialog = openDialog(form, title);
  dialog.addEventListener('cancel', (event) => { // The Esc key, or Back on a phone.
    if (button.disabled || (typed && !confirm('Close this without saving?'))) event.preventDefault();
  });
  dialog.addEventListener('close', () => { if (outOfDate) route(); });
  return form;
}

/** A dialog for pasting rows from a spreadsheet, or choosing a CSV file. */
function importDialog({ title, intro, placeholder, save }) {
  const area = h('textarea', { id: 'f-table', name: 'table', rows: 9, required: true, spellcheck: 'false', placeholder });
  const file = h('input', { id: 'f-file', type: 'file', accept: '.csv,.txt,.xlsx,.xls,text/csv', onchange: async () => {
    if (!file.files[0]) return;
    const error = form.querySelector('.error');
    error.replaceChildren();
    try {
      area.value = await readList(file.files[0]);
    } catch (thrown) {
      file.value = '';
      error.replaceChildren(problemText(thrown instanceof ApiError ? thrown : await crashed(thrown)));
    }
  } });
  const form = formDialog({ title, action: title, fields: [h('p', {}, intro), field('Your list', area), field('Or choose a CSV file', file)], save: ({ table }) => save(table) });
}

const input = (name, value = '', props = {}) => h('input', { id: `f-${name}`, name, value, autocomplete: 'off', ...props });
const checkbox = (name, label, checked) =>
  h('label', { class: 'check' }, h('input', { type: 'checkbox', name, checked }), label);
const option = (value, label) => h('option', { value }, label);

/** Filters table rows as you type. `items` and `rows` are in the same order. */
function searchBox(label, items, rows, { search = createSearch(items), after } = {}) {
  return h('input', { type: 'search', class: 'search', placeholder: label, 'aria-label': label, oninput: (event) => {
    const found = new Set(search(event.target.value));
    rows.forEach((row, index) => { row.hidden = !found.has(items[index]); });
    after?.();
  } });
}

/** `editable` is for lists whose last column is an Edit button, which phones show beside the name. */
function table(headings, rows, { editable = false } = {}) {
  return h('table', { class: `table${editable ? ' editable' : ''}` },
    h('thead', {}, h('tr', {}, headings.map((heading) => h('th', { scope: 'col' }, heading)))), h('tbody', {}, rows));
}

/** A button that copies text and says so. */
function copyButton(label, content) {
  const button = h('button', { class: 'button primary', type: 'button', onclick: async () => {
    try { await navigator.clipboard.writeText(content); button.textContent = 'Copied'; } catch { toast(new ApiError('APP-04', 'Couldn’t copy. Select the text and copy it yourself.')); }
  } }, label);
  return button;
}

/** The first visit to a new portal. Nobody has a password until it's chosen here. */
function showSetup() {
  const password = (name, label, hint) =>
    field(label, h('input', { id: `f-${name}`, name, type: 'password', required: true, minlength: 10, maxlength: 200, autocomplete: 'new-password' }), hint);
  root.replaceChildren(signInPage({
    businessName,
    title: businessName ? `Set up ${businessName}` : 'Set up your portal',
    intro: 'Choose the password you’ll use to manage orders, products, retailers and settings.',
    button: 'Save and continue',
    fields: [
      setup.codeNeeded && field('Setup code', input('code', '', { required: true, spellcheck: 'false' }), 'It’s in your server’s log. On Render, open the service and choose Logs.'),
      !businessName && field('Business name', input('businessName', '', { required: true, maxlength: 60 }), 'Shown in the browser tab and in emails.'),
      password('password', 'Admin password', 'At least 10 characters. It’s stored scrambled, so keep a note of it somewhere safe.'),
      password('repeat', 'Repeat the password'),
    ],
    action: async ({ repeat, ...values }) => {
      if (values.password !== repeat) throw new ApiError('SIGN-11', 'The two passwords don’t match.');
      // A new portal starts in this computer's time zone. It can be changed in Settings.
      if (!businessName) values.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      await api('/admin/setup', { method: 'POST', body: values });
      setup.needed = false;
      businessName ||= values.businessName;
      await route();
    },
  }));
  root.querySelector('input').focus();
  settled();
}

function showSignIn(message) {
  for (const dialog of document.querySelectorAll('dialog')) dialog.close();
  if (setup.needed) return showSetup();
  root.replaceChildren(signInPage({
    businessName,
    title: 'Admin',
    intro: message ?? `Manage orders, products and retailers for ${businessName}.`,
    fields: [
      setup.team && field('Username', h('input', { id: 'username', name: 'username', maxlength: 80, autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' }), 'The main admin leaves this empty.'),
      field('Password', h('input', { id: 'password', name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
    ],
    action: async ({ username, password }) => {
      await api('/admin/login', { method: 'POST', body: { username, password } });
      justSignedIn = true;
      await route();
      justSignedIn = false;
    },
  }));
  root.querySelector('input').focus();
  settled();
}

// ---- Ordering for a shop, and the file for SAP ----

/** Choose a shop, then carry on in the same order page its owner uses. */
function chooseShop(retailers) {
  const shops = retailers.filter((r) => r.active);
  const error = h('p', { class: 'error', role: 'alert' });
  const buttons = shops.map((shop) => {
    const button = h('button', { class: 'shop', type: 'button', onclick: () => busy(button, async () => {
      await api('/admin/order-for', { method: 'POST', body: { retailer: shop.id } });
      location.href = '/';
    }, error) }, h('b', {}, shop.name), h('span', { class: 'sub' }, [shop.customer_code, shop.address].filter(Boolean).join(', ')));
    return h('li', {}, button);
  });
  const dialog = openDialog(h('div', { class: 'sheet' }, h('h2', {}, 'Which retailer is this order for?'),
    shops.length > 0 && searchBox('Search retailers', shops, buttons, { search: createSearch(shops, SHOP_FIELDS) }),
    shops.length ? h('ul', { class: 'shops' }, buttons) : h('p', {}, 'Add a retailer first.'), error,
    h('div', { class: 'actions' }, h('button', { class: 'button', type: 'button', onclick: () => dialog.close() }, 'Cancel'))), 'New order');
}

const SHOP_FIELDS = [['name', 3], ['customer_code', 2], ['sold_to', 2], ['sfa_code', 2], ['so_name', 1], ['username', 2], ['email', 1], ['phone', 1], ['address', 1]];
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const saveFile = (blob, name) => {
  const link = h('a', { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
};

/**
 * Downloads orders in SAP's upload format, and says which ones SAP would refuse: one delivery day's,
 * or one upload's. Once focused MCs are chosen in Settings there are two files, each with its own button.
 */
function sapDialog(upload) {
  const day = input('date', filters.delivery || account.nextDelivery, { type: 'date', required: true, onchange: () => check() });
  const source = h('select', { id: 'f-source', name: 'source', onchange: () => check() }, option('', 'All orders'), Object.entries(KINDS).map(([key, { title }]) => option(key, title)));
  const plant = plantBox('', 'All plants', () => check());
  const again = h('input', { type: 'checkbox', onchange: () => check() });
  const error = h('p', { class: 'error', role: 'alert' });
  const files = h('div', { class: 'sap-files' });
  const choice = () => ({ ...(upload ? { upload: upload.id } : { date: day.value, source: source.value, plant: plant.value.trim() }), again: again.checked });
  let latest = 0;

  /** What one file holds, with its button. */
  function filePart(file, title, { orders, lines, incomplete, already }) {
    const button = h('button', { class: 'button primary', type: 'button', disabled: !orders, onclick: () => busy(button, async () => {
      saveFile(await api('/admin/sap', { method: 'POST', body: { ...choice(), file }, file: XLSX }), `sap-orders-${file === 'other' ? 'nilgiris-' : ''}${upload ? upload.source : day.value}.xlsx`);
      toast('SAP file downloaded. These orders won’t be in the next one.');
      again.checked = false;
      await check();
    }, error) }, title ? `Download ${title} file` : 'Download SAP file');
    return h('section', { class: 'sap-state' },
      title && h('h3', {}, title, h('span', { class: 'sub' }, file === 'other' ? 'All other MCs, with the Nilgiris plant code' : 'Focused MCs, with the BrandBridge plant')),
      h('p', {}, orders ? [h('b', {}, plural(orders, 'order')), ` with ${plural(lines, 'line')}, ready for SAP.`] : `No new orders are ready${upload ? '' : ' for this day'}.`,
        already > 0 && !again.checked && ` ${plural(already, 'order')} already downloaded.`),
      incomplete.length > 0 && h('div', { class: 'notice warning' },
        h('p', {}, h('b', {}, `${plural(incomplete.length, 'order')} left out, because SAP needs more details:`)),
        h('ul', {}, incomplete.slice(0, 50).map(({ number, name, missing }) => h('li', {}, `${number}, ${name}: ${missing.join('; ')}`))),
        incomplete.length > 50 && h('p', {}, `And ${incomplete.length - 50} more.`),
        h('p', {}, 'Add these under Products or Retailers, then download again.')),
      button);
  }

  async function check() {
    const turn = ++latest;
    for (const button of files.querySelectorAll('button')) button.disabled = true;
    error.replaceChildren();
    if (!upload && !day.value) return;
    try {
      const { other, ...focused } = await api(`/admin/sap?${new URLSearchParams(choice())}`);
      if (turn !== latest) return;
      files.replaceChildren(filePart('focused', other && 'BrandBridge', focused), other ? filePart('other', 'Nilgiris', other) : '');
    } catch (thrown) {
      if (turn === latest) error.replaceChildren(problemText(thrown instanceof ApiError ? thrown : await crashed(thrown)));
    }
  }

  const title = upload ? `SAP files for ${upload.name || KINDS[upload.source].title}` : 'Download orders for SAP';
  const dialog = openDialog(h('div', { class: 'sheet' }, h('h2', {}, title),
    !upload && [h('div', { class: 'pair' }, field('Delivery day', day), field('Orders from', source)), field('BrandBridge plant', plant)],
    h('label', { class: 'check' }, again, 'Include orders already downloaded'), h('div', { role: 'status' }, files), error,
    h('div', { class: 'actions' }, h('button', { class: 'button', type: 'button', onclick: () => dialog.close() }, 'Close'))), title);
  dialog.addEventListener('close', () => route());
  check();
}

/** The plants from Settings to choose from, or a box to type in while there's no list. */
function plantBox(value, none, onchange) {
  if (!account.plants.length) return input('plant', value, { maxlength: 10, onchange, placeholder: none });
  const known = account.plants.some(({ code }) => code === value);
  return h('select', { id: 'f-plant', name: 'plant', value, onchange }, option('', none),
    value && !known && option(value, value), account.plants.map(({ code, name }) => option(code, [code, name].filter(Boolean).join(' '))));
}

// ---- Orders ----

/** Where an order came from: its PO or SFA order number, and the sales officer (SO). */
const origin = ({ source, reference, so, po_expiry: expiry }, full) => [
  source !== 'store' && !reference && KINDS[source]?.title.replace(/s$/, ''),
  reference && `${source === 'sfa' ? 'SFA order' : 'PO'} ${reference}`,
  expiry && full && `PO expires ${formatDay(expiry)}`, so && `SO ${so}`].filter(Boolean).join(', ');

/** Whether all of an order has gone to SAP, or only the lines for one of the two files. */
const inSap = ({ sap_at: at, items }) => at && (items.some((item) => item.sap_to) && items.some((item) => !item.sap_to) ? 'Partly in a SAP file' : 'In a SAP file');

const query = (extra = {}) =>
  new URLSearchParams(Object.entries({ ...filters, ...extra }).filter(([, value]) => value)).toString();

async function showOrders() {
  const [first, { retailers }] = await Promise.all([api(`/admin/orders?${query()}`), api('/admin/retailers')]);

  const list = h('tbody');
  const csv = downloadButton('Download for Excel', () => `/admin/orders.csv?${query()}`, 'orders.csv');
  const empty = h('p', { class: 'empty' });
  const more = h('button', { class: 'button more', type: 'button', onclick: () => busy(more, () => load(list.lastElementChild.dataset.id)) }, 'Show older orders');
  let latest = 0;

  function statusSelect(order) {
    const select = h('select', {
      'aria-label': `Status of order ${order.number}`, value: order.status,
      onchange: async () => {
        select.disabled = true;
        try {
          Object.assign(order, (await api(`/admin/orders/${order.id}`, { method: 'PATCH', body: { status: select.value, was: order.status } })).order);
          toast(`Order ${order.number} marked ${STATUS[order.status].toLowerCase()}.`);
          await refreshAccount();
        } catch (thrown) {
          const error = thrown instanceof ApiError ? thrown : await crashed(thrown);
          if (error.code === 'ORD-10') order.status = error.body.status; // What someone else has just set it to.
          select.value = order.status;
          if (error.status === 401) showSignIn(signedOut()); else toast(error);
        }
        select.disabled = false;
      },
    }, Object.entries(STATUS).map(([value, label]) => option(value, label)));
    return select;
  }

  const mailState = ({ emails, upload_id: uploaded }) => [
    uploaded && !emails.order ? badge('neutral', 'Uploaded') : emails.order ? mailBadge(emails.order.status) : badge('neutral', 'Not emailed'),
    emails.copy?.status === 'failed' && h('span', { class: 'sub' }, 'Retailer’s copy failed'),
  ];

  function orderRow(order) {
    const mail = h('td', {}, mailState(order));
    const row = h('tr', {},
      h('td', {}, h('button', { class: 'serial serial-button', type: 'button', 'aria-label': `Open order ${order.number}`, onclick: () => openOrder(order, mail) }, String(order.number))),
      h('td', { class: 'nowrap' }, formatDate(order.created_at), h('span', { class: 'sub' }, formatTime(order.created_at)),
        order.delivery_date && h('span', { class: 'sub' }, `For ${formatDay(order.delivery_date)}`)),
      h('td', { class: 'wide' }, h('b', {}, order.retailer_name),
        h('span', { class: 'sub' }, order.items.slice(0, 4).map((i) => `${i.name} ${i.qty}`).join(', '),
          order.items.length > 4 && ` and ${order.items.length - 4} more`),
        origin(order) && h('span', { class: 'sub' }, origin(order)),
        (order.placed_by || order.sap_at) && h('span', { class: 'sub' }, [order.placed_by && `${order.upload_id ? 'Uploaded' : 'Placed'} by ${order.placed_by}`, inSap(order)].filter(Boolean).join('. '))),
      mail,
      h('td', { class: 'last' }, statusSelect(order)));
    row.dataset.id = order.id;
    return row;
  }

  function openOrder(order, mail) {
    const error = h('p', { class: 'error', role: 'alert' });

    function mailLine(kind, label) {
      const email = order.emails[kind];
      const state = email ? `${MAIL[email.status]}${email.status === 'sent' && email.recipient ? ` to ${email.recipient}` : ''}`
        : order.retailer_email ? 'Not emailed' : 'No email address when ordered';
      const send = h('button', { class: 'button', type: 'button', onclick: () => busy(send, async () => {
        Object.assign(order, (await api(`/admin/orders/${order.id}/email`, { method: 'POST', body: { kind } })).order);
        mail.replaceChildren(...mailState(order).filter(Boolean));
        await refreshAccount();
        dialog.close();
        openOrder(order, mail);
        if (order.emails[kind].status === 'sent') toast(`Order ${order.number} emailed.`);
      }, error) }, email?.status === 'sent' ? 'Send again' : 'Send email');
      return h('li', {},
        h('div', {}, h('b', {}, label), h('span', { class: `sub mail-${email?.status}` }, state),
          email?.status === 'failed' && h('span', { class: 'sub' }, `${email.error} `, codeMark('MAIL-04'))),
        account.emailMode !== 'preview' && isSales() && send);
    }

    const dialog = openDialog(h('div', { class: 'slip' },
      h('div', { class: 'slip-head' }, h('h2', {}, order.retailer_name), h('p', { class: 'serial' }, String(order.number))),
      h('p', { class: 'slip-meta' }, `${formatDate(order.created_at)}, ${formatTime(order.created_at)}`),
      h('p', { class: 'slip-delivery' }, [order.delivery_date && `Delivery on ${formatDay(order.delivery_date)}`, order.plant && `plant ${order.plant}`,
        order.placed_by && `${order.upload_id ? 'uploaded' : 'placed'} by ${order.placed_by}`, order.sap_at && `${inSap(order) === 'Partly in a SAP file' ? 'partly ' : ''}in the SAP file of ${formatDate(order.sap_at.split(' ')[0])}, ${formatTime(order.sap_at.split(' ')[0])}`].filter(Boolean).join(', ')),
      origin(order, true) && h('p', {}, origin(order, true)),
      (order.customer_code || order.retailer_phone || order.retailer_address) && h('p', {},
        [order.customer_code && `Ship-to party ${order.customer_code}`, order.retailer_phone, order.retailer_address].filter(Boolean).join(', ')),
      slipLines(order.items, { detailed: true }), slipTotals(order.items),
      order.note && h('p', { class: 'slip-note' }, order.note),
      (!order.upload_id || order.emails.order) && h('ul', { class: 'mail-list' }, mailLine('order', 'Email to you'), mailLine('copy', 'Copy to retailer')),
      error,
      h('div', { class: 'actions' },
        h('button', { class: 'button primary', type: 'button', onclick: () => dialog.close() }, 'Close'))), `Order ${order.number}`);
  }

  function draw(page, append) {
    const rows = page.orders.map(orderRow);
    if (append) list.append(...rows); else list.replaceChildren(...rows);
    more.hidden = !page.more;
    empty.hidden = list.children.length > 0;
    grid.hidden = !empty.hidden;
    empty.textContent = Object.values(filters).some(Boolean)
      ? 'No orders match these filters.'
      : 'No orders yet. Add your products and retailers, then send each retailer their sign-in details.';
  }

  async function load(before) {
    const turn = ++latest;
    const page = await api(`/admin/orders?${query({ before })}`);
    if (turn === latest) draw(page, Boolean(before)); // Ignore replies to filters that have since changed.
  }

  const filter = (key, label, control) => {
    control.id = `filter-${key}`;
    control.addEventListener('change', () => {
      filters[key] = control.value;
      load().catch(handleError);
    });
    return field(label, control);
  };

  const grid = table(['Order', 'Placed and delivery', 'Retailer and items', 'Email', 'Status'], []);
  grid.querySelector('tbody').replaceWith(list);
  layout('orders',
    h('div', { class: 'page-head' }, h('h1', {}, 'Orders'), h('div', { class: 'actions' }, csv,
      h('button', { class: 'button', type: 'button', onclick: () => sapDialog() }, 'Download for SAP'),
      isSales() && h('button', { class: 'button primary', type: 'button', onclick: () => chooseShop(retailers) }, 'New order'))),
    account.emailMode === 'preview' && isAdmin() && h('p', { class: 'notice warning' }, 'Emails aren’t being sent yet. You can read each one on the ', h('a', { href: '#emails' }, 'Emails page'), ', and turn sending on in ', h('a', { href: '#settings' }, 'Settings'), '.'),
    filters.upload && h('p', { class: 'notice info alert' }, 'Showing the orders from one upload.',
      h('button', { class: 'button', type: 'button', onclick: () => { filters.upload = ''; route(); } }, 'Show all orders')),
    h('div', { class: 'filters' },
      filter('delivery', 'Delivery day', h('input', { type: 'date', value: filters.delivery })),
      filter('from', 'Placed from', h('input', { type: 'date', value: filters.from })),
      filter('to', 'Placed to', h('input', { type: 'date', value: filters.to })),
      filter('source', 'Orders from', h('select', { value: filters.source }, option('', 'All'), Object.entries(KINDS).map(([key, { title }]) => option(key, title)))),
      filter('retailer', 'Retailer', h('select', { value: filters.retailer }, option('', 'All retailers'), retailers.map((r) => option(String(r.id), r.name)))),
      filter('status', 'Status', h('select', { value: filters.status }, option('', 'Any status'), Object.entries(STATUS).map(([v, l]) => option(v, l)))),
      filter('email', 'Email', h('select', { value: filters.email }, option('', 'Any'), option('failed', 'Failed')))),
    grid, empty, more);
  draw(first, false);
}

// ---- Uploading orders ----

/** The three kinds of orders. `type` is which stores they come from. */
const KINDS = {
  sfa: {
    title: 'SFA orders', type: 'sfa', about: 'The secondary order report from the SFA app, as it downloads. It already has the SO name on each order.',
    wants: 'Upload the report as .xlsx or .csv, without changing it. Visits without an order and orders cancelled in SFA are left out, and orders uploaded before aren’t added twice.',
  },
  chain: {
    title: 'Chain outlet orders', type: 'chain', about: 'Orders from chain outlets in an Excel sheet, with PO number, PO expiry date and SO name.', template: 'chain-orders.xlsx',
    wants: 'Fill in the format sheet, which explains each column and lists your stores and products. One sheet can hold many POs for many outlets. They’re numbered in the order they come in the sheet.',
  },
  store: {
    title: 'Franchise store orders', type: 'franchise', about: 'Stores place these on the portal themselves. Upload a sheet only for a store that sent you one.', template: 'store-order.xlsx',
    wants: 'Orders placed on the portal are already under Orders, with the SO from the Store and SO list.',
  },
};
const TYPES = { franchise: 'Franchise store', chain: 'Chain outlet', sfa: 'SFA store' };
const BIGGEST = 5_000_000;

async function showUpload() {
  const [{ uploads }, { retailers }] = await Promise.all([api('/admin/uploads'), api('/admin/retailers')]);
  const panel = h('div', { class: 'upload-panel' });

  const cards = Object.entries(KINDS).map(([key, { title, about }]) => h('button', {
    class: 'upload-card', type: 'button', 'aria-pressed': 'false', onclick: () => { startAgain(); choose(key); },
  }, h('b', {}, title), h('span', {}, about)));
  function choose(key) {
    uploadKind = key;
    cards.forEach((card, index) => card.setAttribute('aria-pressed', String(Object.keys(KINDS)[index] === key)));
    drawForm(key);
  }
  /** The last upload's message goes once someone starts on the next one. */
  const startAgain = () => root.querySelector('.just-saved')?.remove();

  function drawForm(source) {
    const kind = KINDS[source];
    const error = h('p', { class: 'error', role: 'alert' });
    const result = h('div', { class: 'upload-result' });
    const shops = retailers.filter((r) => r.active && r.type === kind.type);
    const file = h('input', { id: 'f-file', type: 'file', required: true, accept: '.xlsx,.xls,.csv,.txt' });
    const button = h('button', { class: 'button primary', type: 'submit' }, 'Check file');
    const template = h('button', { class: 'text-button', type: 'button', onclick: () => busy(template, async () =>
      saveFile(await api(`/admin/uploads/template?source=${source}`, { file: XLSX }), kind.template), error) }, source === 'chain' ? 'Download the format sheet' : 'Download an empty sheet to fill in');
    const store = h('select', { id: 'f-retailer', name: 'retailer' }, option('', 'As in the sheet'), shops.map((r) => option(String(r.id), [r.name, r.customer_code].filter(Boolean).join(', '))));

    const form = h('form', {
      oninput: () => { startAgain(); result.replaceChildren(); }, // What was checked no longer fits what's chosen.
      onsubmit: (event) => {
        event.preventDefault();
        busy(button, async () => {
          const [chosen] = file.files;
          if (chosen.size > BIGGEST) throw new ApiError('UPL-04', 'That file is too big. Upload fewer days or orders at a time.');
          // Read once, so what's saved is what was checked, even if the file is changed in between.
          const upload = await chosen.arrayBuffer().catch(() => { throw new ApiError('UPL-01', 'That file can’t be read. Close it in Excel, then choose it again.'); });
          const chosenBy = { source, name: chosen.name, ...Object.fromEntries([...new FormData(form)].filter(([, value]) => typeof value === 'string' && value)) };
          const send = (extra) => api(`/admin/uploads?${new URLSearchParams({ ...chosenBy, ...extra })}`, { method: 'POST', upload });
          drawResult(result, kind, await send(), (expect) => send({ save: true, expect }));
        }, error);
      },
    },
    h('div', { class: 'pair' },
      field('File', file, 'Excel (.xlsx) or CSV.'),
      field('Delivery day', input('delivery', account.nextDelivery, { type: 'date', required: true, min: shiftDay(account.today, 1) }), 'For every order in the file.')),
    source !== 'sfa' && [
      h('p', { class: 'hint' }, 'Fill these in only if the sheet doesn’t have them:'),
      h('div', { class: 'pair' }, field('Store', store), field('SO name', input('so', '', { maxlength: 60, placeholder: 'From the Store and SO list' }))),
      h('div', { class: 'pair' }, field('PO number', input('reference', '', { maxlength: 35 })), field('PO expiry date', input('expiry', '', { type: 'date' })))],
    error,
    h('div', { class: 'actions' }, button, kind.template && template));

    panel.replaceChildren(h('section', { class: 'settings-part' },
      h('div', {}, h('h2', {}, kind.title), h('p', { class: 'hint' }, kind.wants),
        source === 'store' && h('p', { class: 'hint' }, h('a', { href: '#sos' }, 'Open the Store and SO list'))),
      form), result);
  }

  /** Everything found in the file, before anything is saved. */
  function drawResult(result, kind, { orders, ready, newStores, newProducts, leftOut, empty, cancelled, cancelledHere, sheets }, save) {
    const count = (state) => orders.filter((order) => order.state === state).length;
    const [here, held] = [count('here'), count('problem')];
    const error = h('p', { class: 'error', role: 'alert' });
    const button = h('button', { class: 'button primary', type: 'button', onclick: () => busy(button, async () => {
      const saved = await save(ready);
      await showUpload();
      root.querySelector('.uploads').before(h('div', { class: 'notice success alert just-saved', role: 'status' },
        h('p', {}, h('b', {}, `${plural(saved.count, 'order')} saved`), `, ${saved.first === saved.last ? `number ${saved.first}` : `numbers ${saved.first} to ${saved.last}`}.`),
        h('div', { class: 'actions' },
          h('button', { class: 'button', type: 'button', onclick: () => showOnly(saved.id) }, saved.count === 1 ? 'Show order' : 'Show orders'),
          h('button', { class: 'button primary', type: 'button', onclick: () => sapDialog({ id: saved.id, source: uploadKind }) }, 'Download for SAP'))));
      root.querySelector('.just-saved').scrollIntoView({ block: 'center' });
    }, error) }, `Save ${plural(ready, 'order')}`);

    /** What isn't in the portal yet, to copy. It pastes straight into the import, or into Excel to add more first. */
    function missing(list, what, page, headings, row) {
      if (!list.length) return '';
      const one = list.length === 1;
      const copy = copyButton(`Copy ${plural(list.length, what)}`, [headings, ...list.map(row)].map((cells) => cells.join('\t')).join('\n'));
      copy.classList.remove('primary');
      return h('div', { class: 'notice warning alert' },
        h('p', {}, h('b', {}, `${plural(list.length, what)} in this file ${one ? 'isn’t' : 'aren’t'} under ${page} yet.`), ` If ${one ? 'it’s' : 'they’re'} right, copy ${one ? 'it' : 'them'} and paste into Import ${page.toLowerCase()}. Then check this file again.`), copy);
    }
    const shopHeadings = ['Name', 'Ship-to party', 'Store type', 'SO name', 'Plant code', 'Address'];
    const STATES = { ready: ['success', 'Ready'], here: ['muted', 'Here already'], problem: ['failed', 'Left out'] };
    const order = { problem: 0, ready: 1, here: 2 };
    const sorted = held ? [...orders].sort((a, b) => order[a.state] - order[b.state]) : orders;
    const split = orders.some((o) => o.other || o.noMc);

    result.replaceChildren(
      h('h2', {}, 'What’s in this file'),
      h('p', { class: 'summary' }, [`${plural(ready, 'order')} ready to save.`, here && `${here} here already.`, held && `${held} left out until ${held === 1 ? 'its problem is' : 'their problems are'} put right.`,
        empty && (kind.type === 'sfa' ? `${plural(empty, 'store visit')} without an order, so skipped.` : `${plural(empty, 'PO')} without any quantity, so skipped.`),
        cancelled && `${cancelled} cancelled in SFA, so skipped.`, sheets.skipped.filter(Boolean).length > 0 && `Sheets without orders: ${sheets.skipped.join(', ')}.`].filter(Boolean).join(' ')),
      cancelledHere.length ? h('div', { class: 'notice warning' }, `Cancelled in SFA after being uploaded: ${cancelledHere.map(({ number, reference }) => `${number} (SFA order ${reference})`).join(', ')}. Cancel ${cancelledHere.length === 1 ? 'it' : 'them'} under Orders too, if SAP hasn’t had ${cancelledHere.length === 1 ? 'it' : 'them'} yet.`) : '',
      leftOut.length ? h('div', { class: 'notice warning' }, `There’s a quantity but no product in ${leftOut.slice(0, 5).join(', ')}${leftOut.length > 5 ? ` and ${leftOut.length - 5} more` : ''}. Totals are fine to leave out. Check that nothing else is missing.`) : '',
      missing(newStores, 'store', 'Retailers', shopHeadings, ({ code, name, so, address }) => [name || code, code, TYPES[kind.type], so, '', address]),
      missing(newProducts, 'product', 'Products', ['SAP SKU ID', 'Name', 'MC', 'MRP'], ({ code, name, mc, mrp }) => [code, name, mc, mrp]),
      h('div', { class: 'actions' }, ready > 0 && button), error,
      table(['Order', 'Store and SO', 'Quantity', 'What happens'], sorted.map((o) => h('tr', {},
        h('td', { class: 'nowrap' }, h('b', {}, o.reference || 'No PO number'), h('span', { class: 'sub' }, formatDay(o.order_date)), o.po_expiry && h('span', { class: 'sub' }, `Expires ${formatDay(o.po_expiry)}`)),
        h('td', { class: 'wide' }, h('b', {}, o.store || 'No store'), h('span', { class: 'sub' }, o.so ? `SO ${o.so}` : 'No SO name')),
        h('td', { class: 'nowrap' }, o.state === 'problem' ? plural(o.lines, 'line') : [o.qty.toLocaleString('en-IN'), h('span', { class: 'sub' }, plural(o.products, 'product'))],
          split && h('span', { class: 'sub' }, [o.focused && `${o.focused} BrandBridge`, o.other && `${o.other} Nilgiris`, o.noMc && `${o.noMc} without an MC`].filter(Boolean).join(', '))),
        h('td', { class: 'wide' }, badge(...(o.changed ? ['warning', 'Here already, but different'] : STATES[o.state])),
          o.number && h('span', { class: 'sub' }, `Order ${o.number}${o.changed ? '. The quantities in the file have changed since. Cancel that order first if this one should replace it.' : ''}`),
          o.state === 'problem' && [...o.problems.slice(0, 6), ...(o.problems.length > 6 ? [`And ${o.problems.length - 6} more.`] : [])]
            .map((problem, index, all) => h('span', { class: 'sub reason' }, `${problem} `, index === all.length - 1 && codeMark('UPL-06'))),
          o.state !== 'here' && o.notes.map((note) => h('span', { class: 'sub note' }, note)))))));
    result.querySelector('h2').tabIndex = -1;
    result.querySelector('h2').focus();
  }

  const showOnly = (upload) => {
    Object.assign(filters, NO_FILTERS, { upload });
    location.hash = '#orders';
  };
  const cancelUpload = (upload) => formDialog({
    title: `Cancel ${plural(upload.untouched, 'order')}?`, action: 'Cancel orders', danger: true,
    fields: [h('p', {}, `This cancels the orders from ${upload.name || 'this upload'} that are still new and not in a SAP file.${upload.untouched < upload.orders ? ` The other ${upload.orders - upload.untouched} stay as they are.` : ''} You can upload the file again afterwards.`)],
    save: async () => {
      const { count } = await api(`/admin/uploads/${upload.id}/cancel`, { method: 'POST' });
      return () => toast(`${plural(count, 'order')} cancelled.`);
    },
  });

  layout('upload',
    h('div', { class: 'page-head' }, h('h1', {}, 'Upload orders')),
    h('p', { class: 'summary' }, 'Choose what you’re uploading. The file is checked first, and nothing is saved until you say so.'),
    h('div', { class: 'upload-cards', role: 'group', 'aria-label': 'What to upload' }, cards),
    panel,
    h('section', { class: 'group uploads' }, h('h2', {}, 'Recent uploads'),
      uploads.length ? table(['File', 'Orders', 'SAP', ''], uploads.map((u) => h('tr', {},
        h('td', { class: 'wide' }, h('b', {}, KINDS[u.source].title), h('span', { class: 'sub' }, u.name), h('span', { class: 'sub' }, `${formatDate(u.created_at)}, ${formatTime(u.created_at)}, by ${u.saved_by}`)),
        h('td', { class: 'nowrap' }, h('button', { class: 'text-button subject', type: 'button', onclick: () => showOnly(u.id) }, plural(u.orders, 'order')),
          h('span', { class: 'sub' }, u.first === u.last ? `Number ${u.first}` : `${u.first} to ${u.last}`), h('span', { class: 'sub' }, `For ${formatDay(u.delivery_date)}`)),
        h('td', {}, !u.live ? badge('muted', 'Cancelled') : u.waiting ? badge('warning', `${plural(u.waiting, 'line')} to download`) : badge('success', 'All downloaded')),
        h('td', { class: 'last wide' }, h('div', { class: 'actions' },
          u.untouched > 0 && h('button', { class: 'text-button danger', type: 'button', onclick: () => cancelUpload(u) }, 'Cancel orders'),
          u.live > 0 && h('button', { class: 'button', type: 'button', onclick: () => sapDialog(u) }, 'Download for SAP'))))))
        : h('p', { class: 'empty' }, 'Nothing has been uploaded yet.')));
  if (uploadKind) choose(uploadKind);
}

// ---- Which sales officer (SO) looks after which store ----

async function showSos() {
  const { retailers } = await api('/admin/retailers');
  const names = () => [...new Set(retailers.map((r) => r.so_name).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const known = h('datalist', { id: 'known-so' });
  const summary = h('p', { class: 'summary' });
  function count() {
    const without = retailers.filter((r) => !r.so_name).length;
    known.replaceChildren(...names().map((name) => h('option', { value: name })));
    summary.textContent = `Every order a store places carries the SO name from this list. ${without ? `${without} of ${plural(retailers.length, 'store')} ${without === 1 ? 'has' : 'have'} no SO yet.` : 'Every store has one.'}`;
  }

  const rows = retailers.map((r) => {
    const error = h('span', { class: 'error', role: 'alert' });
    const box = input('so_name', r.so_name, { id: `so-${r.id}`, 'aria-label': `SO for ${r.name}`, maxlength: 60, list: 'known-so', placeholder: 'No SO yet', onchange: async () => {
      if (box.value.trim() === r.so_name) return;
      error.replaceChildren();
      try {
        ({ so_name: r.so_name } = await api(`/admin/retailers/${r.id}`, { method: 'PATCH', body: { so_name: box.value, was: r.so_name }, repeat: true }));
        toast(r.so_name ? `${r.name} is now with ${r.so_name}.` : `${r.name} has no SO now.`);
      } catch (thrown) {
        const problem = thrown instanceof ApiError ? thrown : await crashed(thrown);
        if (problem.status === 401) return showSignIn(signedOut());
        if (problem.body.so_name !== undefined) r.so_name = problem.body.so_name; // What someone else has just made it.
        error.replaceChildren(problemText(problem));
      }
      box.value = r.so_name;
      count();
    } });
    return h('tr', { class: !r.active && 'off' },
      h('td', { class: 'wide' }, h('b', {}, r.name), h('span', { class: 'sub' }, [TYPES[r.type], !r.active && 'blocked'].filter(Boolean).join(', '))),
      h('td', { class: 'code' }, r.customer_code || h('span', { class: 'sub' }, 'No ship-to party yet'), r.sfa_code && h('span', { class: 'sub' }, `SFA ${r.sfa_code}`)),
      h('td', { class: 'wide' }, box, error));
  });

  const importList = () => importDialog({
    title: 'Import SO names',
    intro: 'Copy your rows from Excel or Google Sheets, with their headings, and paste them here. Use Customer code (or Store name) and SO name. This only fills in the SO for stores that are already under Retailers.',
    placeholder: 'Customer code, Store name, SO name\n100234, Sharma Stores, Ravi',
    save: async (pasted) => {
      const { count: changed } = await api('/admin/so/import', { method: 'POST', body: { table: pasted } });
      return () => toast(`SO saved for ${plural(changed, 'store')}.`);
    },
  });

  count();
  layout('retailers',
    h('div', { class: 'page-head' }, h('h1', {}, 'Store and SO'), h('div', { class: 'actions' },
      h('a', { class: 'button', href: '#retailers' }, 'Back to retailers'),
      retailers.length > 0 && downloadButton('Download list', () => '/admin/so.csv', 'store-and-so.csv'),
      h('button', { class: 'button primary', type: 'button', onclick: importList }, 'Import SO names'))),
    retailers.length ? [summary, known, searchBox('Search by store, code or SO', retailers, rows, { search: createSearch(retailers, [['name', 3], ['so_name', 3], ['customer_code', 2], ['sfa_code', 2]]) }),
      table(['Store', 'Codes', 'SO name'], rows)]
      : h('p', { class: 'empty' }, 'Add your stores under Retailers first.'));
}

// ---- Emails ----

async function showEmails() {
  const first = await api('/admin/emails');
  const list = h('tbody');
  const more = h('button', { class: 'button more', type: 'button', onclick: () => busy(more, async () =>
    draw(await api(`/admin/emails?before=${list.lastElementChild.dataset.id}`))) }, 'Show older emails');

  function open(email) {
    const line = (label, value) => [h('dt', {}, label), h('dd', {}, value)];
    const dialog = openDialog(h('div', { class: 'sheet' },
      h('h2', {}, email.subject),
      h('dl', { class: 'envelope' },
        line('From', email.from || 'Not set'),
        line('To', email.to.join(', ') || 'Not set'),
        line('Replies go to', email.replyTo.join(', ') || 'The sender'),
        line('Status', MAIL[email.status] + (email.error ? `. ${email.error}` : ''))),
      h('iframe', { class: 'message', sandbox: '', title: 'Message', src: `/api/admin/emails/${email.id}/message` }),
      h('div', { class: 'actions' }, h('button', { class: 'button primary', type: 'button', onclick: () => dialog.close() }, 'Close'))), email.subject);
    dialog.classList.add('wide-dialog');
  }

  function draw(page) {
    list.append(...page.emails.map((email) => {
      const row = h('tr', {},
        h('td', { class: 'wide' }, h('button', { class: 'text-button subject', type: 'button', onclick: () => open(email) }, email.subject)),
        h('td', { class: 'wide' }, email.to.join(', ') || 'No address set', h('span', { class: 'sub' }, email.kind === 'copy' ? 'Copy to retailer' : 'Order to you')),
        h('td', { class: 'nowrap' }, formatDate(email.created_at), h('span', { class: 'sub' }, formatTime(email.created_at))),
        h('td', {}, mailBadge(email.status)));
      row.dataset.id = email.id;
      return row;
    }));
    more.hidden = !page.more;
  }

  const grid = table(['Subject', 'To', 'Order placed', 'Status'], []);
  grid.querySelector('tbody').replaceWith(list);
  draw(first);
  layout('emails',
    h('div', { class: 'page-head' }, h('h1', {}, 'Emails')),
    account.emailMode === 'preview' && h('p', { class: 'notice warning' }, 'Nothing is being sent yet. These are the emails the portal would send. After you turn sending on in ', h('a', { href: '#settings' }, 'Settings'), ', new orders are emailed automatically. The ones saved before then are not sent unless you open the order and send them.'),
    first.emails.length ? [grid, more] : h('p', { class: 'empty' }, 'No emails yet. Each order adds one to you, and a copy to the retailer if they have an email address.'));
}

// ---- Daily totals ----

function shiftDay(date, days) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

async function showTotals() {
  totalsDate ||= account.today;
  const totals = await api(`/admin/totals?${new URLSearchParams({ date: totalsDate, by: totalsBy })}`);
  const go = (date) => { totalsDate = date; route(); };
  const step = (days, label) => h('button', { class: 'button', type: 'button', onclick: () => go(shiftDay(totalsDate, days)) }, label);
  const by = h('select', { value: totalsBy, 'aria-label': 'Count orders by', onchange: () => { totalsBy = by.value; route(); } }, option('order', 'By day ordered'), option('delivery', 'By delivery day'));
  const picker = h('input', { type: 'date', value: totalsDate, 'aria-label': 'Day', onchange: () => { if (picker.value) go(picker.value); } });

  layout('totals',
    h('div', { class: 'page-head' }, h('h1', {}, 'Daily totals'),
      h('div', { class: 'actions day-picker' }, by, step(-1, 'Previous day'), picker, step(1, 'Next day'),
        totalsDate !== account.today && h('button', { class: 'text-button', type: 'button', onclick: () => go(account.today) }, 'Today'))),
    totals.products.length ? [
      h('p', { class: 'summary' }, `${plural(totals.orders, 'order')} from ${plural(totals.retailers, 'retailer')} ${totalsBy === 'delivery' ? 'for delivery on' : 'on'} ${formatDate(`${totalsDate}T12:00:00`)}. Orders marked ${STATUS.cancelled} aren’t counted.`),
      table(['Product', 'Total', 'Ordered by'], totals.products.map((p) => h('tr', {},
        h('td', {}, h('b', {}, p.name), h('span', { class: 'sub code' }, productCode(p))),
        h('td', { class: 'nowrap total' }, h('b', {}, p.qty.toLocaleString('en-IN')), p.unit && ` ${p.unit}`),
        h('td', { class: 'wide' }, h('ul', { class: 'buyers' }, p.retailers.map((r) => h('li', {}, `${r.name} `, h('b', {}, r.qty.toLocaleString('en-IN'))))))))),
    ] : h('p', { class: 'empty' }, `No orders ${totalsBy === 'delivery' ? 'for delivery ' : ''}on ${formatDate(`${totalsDate}T12:00:00`)}.`));
}

// ---- Products ----

async function showProducts() {
  const { products } = await api('/admin/products');
  const known = (key) => h('datalist', { id: `known-${key}` },
    [...new Set(products.map((p) => p[key]).filter(Boolean))].sort().map((value) => h('option', { value })));

  function edit(product) {
    formDialog({
      title: product ? 'Edit product' : 'Add product',
      action: product ? 'Save changes' : 'Add product',
      fields: [
        field('Product name', input('name', product?.name, { required: true, maxlength: 120 })),
        h('div', { class: 'pair' },
          field('SAP SKU ID', input('sap_sku', product?.sap_sku, { required: !product, maxlength: 40 }), 'Also called Article or material number.'),
          product && field('SKU code', input('sku', product.sku, { maxlength: 40 }), 'The portal’s own code. Leave it empty to use the SAP one.')),
        h('div', { class: 'pair' },
          field('Brand', input('brand', product?.brand, { maxlength: 60, list: 'known-brand' })),
          field('Category (MC)', input('category', product?.category, { maxlength: 60, list: 'known-category' }))),
        known('brand'), known('category'),
        h('div', { class: 'pair' },
          field('Pack size', input('pack_size', product?.pack_size, { maxlength: 40, placeholder: '150 g' })),
          field('MRP (₹)', input('mrp', product?.mrp ?? '', { inputmode: 'decimal', maxlength: 14 }))),
        field('Ordered in', input('unit', product?.unit, { maxlength: 30 }), 'What a quantity of 1 means, for example pcs, pack or box of 12.'),
      ],
      save: async (values) => {
        await api(product ? `/admin/products/${product.id}` : '/admin/products', { method: product ? 'PUT' : 'POST', body: { ...values, was: product } });
        return () => toast(product ? 'Changes saved.' : `${values.name} added.`);
      },
      remove: product && isAdmin() && (() => confirmDelete([product])),
    });
  }

  const bulk = (action, list) => api('/admin/products/bulk', { method: 'POST', body: { action, ids: list.map((p) => p.id) } });

  function confirmDelete(list) {
    const what = list.length === 1 ? list[0].name : plural(list.length, 'product');
    formDialog({
      title: `Delete ${what}?`,
      action: 'Delete',
      danger: true,
      fields: [h('p', {}, 'Past orders keep their details, but this can’t be undone. To stop orders for a while, make ' + (list.length === 1 ? 'it' : 'them') + ' inactive instead.')],
      save: async () => { await bulk('delete', list); return () => toast(`${what} deleted.`); },
    });
  }

  const importList = () => importDialog({
    title: 'Import products',
    intro: 'Copy your rows from Excel or Google Sheets, with their headings, and paste them here. Use any of these headings: SAP SKU ID (or Article), SKU code, Name, Brand, MC (or Category), Pack size, MRP, Unit. Products already here are matched by their code, or by the same name if they have no SAP SKU ID yet, and updated. Columns you leave out and empty cells stay as they are. To clear something, edit the product.',
    placeholder: 'SAP SKU ID, Name, Brand, MC, Pack size, MRP\n100234, Plum cake 200g, Nilgiris, Cakes, 200 g, 120',
    save: async (pasted) => {
      const { count, added } = await api('/admin/products/import', { method: 'POST', body: { table: pasted } });
      return () => toast(`${plural(added, 'product')} added and ${count - added} updated.`);
    },
  });

  function activeSwitch(product, row) {
    const label = h('span');
    const button = h('button', { class: 'switch', type: 'button', role: 'switch', 'aria-label': `${product.name} can be ordered`,
      onclick: () => busy(button, async () => {
        await bulk(product.active ? 'deactivate' : 'activate', [product]);
        product.active = !product.active;
        draw();
      }) }, label);
    function draw() {
      button.setAttribute('aria-checked', String(Boolean(product.active)));
      label.textContent = product.active ? 'Active' : 'Inactive';
      row.classList.toggle('off', !product.active);
      const active = products.filter((p) => p.active).length;
      count.textContent = [`Retailers can order ${active.toLocaleString('en-IN')} of ${plural(products.length, 'product')}.`, ...missing].join(' ');
    }
    draw();
    return button;
  }

  const count = h('p', { class: 'summary' });
  // What the product master still lacks, so it's easy to see when it's ready.
  const gaps = [['sap_sku', 'SAP SKU ID'], ['brand', 'brand'], ['category', 'category'], ['pack_size', 'pack size'], ['mrp', 'MRP']]
    .map(([key, label]) => [label, products.filter((p) => !p[key]).length]).filter(([, lacking]) => lacking);
  const missing = gaps.length ? [`Still to fill in: ${gaps.map(([label, lacking]) => `${label} for ${lacking.toLocaleString('en-IN')}`).join(', ')}.`] : [];
  // Ticked products can be switched or deleted together.
  const boxes = new Map();
  const ticked = () => products.filter((p) => boxes.get(p).checked);
  const all = h('input', { type: 'checkbox', onchange: () => {
    for (const [, box] of boxes) if (!box.closest('tr').hidden) box.checked = all.checked;
    drawTicked();
  } });
  const tickedCount = h('span');
  const bulkButton = (label, run, danger) => {
    const button = h('button', { class: `button${danger ? ' danger' : ''}`, type: 'button', onclick: () => busy(button, async () => run(ticked())) }, label);
    return button;
  };
  const switchAll = (action, word) => async (list) => {
    await bulk(action, list);
    await route();
    toast(`${plural(list.length, 'product')} made ${word}.`);
  };
  const tickedActions = h('div', { class: 'actions' },
    bulkButton('Make active', switchAll('activate', 'active')),
    bulkButton('Make inactive', switchAll('deactivate', 'inactive')),
    isAdmin() && bulkButton('Delete', confirmDelete, true));

  function drawTicked() {
    // A product hidden by the search is never changed without being seen.
    for (const [, box] of boxes) if (box.closest('tr').hidden) box.checked = false;
    const shown = [...boxes.values()].filter((box) => !box.closest('tr').hidden).length;
    const count = ticked().length;
    all.checked = count > 0 && count === shown;
    all.indeterminate = count > 0 && count < shown;
    tickedCount.textContent = count ? `${count.toLocaleString('en-IN')} selected` : 'Select all';
    tickedActions.hidden = !count;
  }

  const rows = products.map((p) => {
    const box = h('input', { type: 'checkbox', onchange: drawTicked });
    boxes.set(p, box);
    const row = h('tr', {},
      h('td', { class: 'wide' }, h('label', { class: 'check' }, box, h('span', {}, h('b', {}, p.name), p.brand && h('span', { class: 'sub' }, p.brand)))),
      h('td', { class: 'code' }, p.sku, p.sap_sku !== p.sku && h('span', { class: 'sub' }, p.sap_sku ? `SAP ${p.sap_sku}` : 'No SAP SKU ID yet')),
      h('td', {}, p.category),
      h('td', { class: 'nowrap' }, p.pack_size, h('span', { class: 'sub' }, mrp(p))));
    row.append(
      h('td', {}, activeSwitch(p, row)),
      h('td', { class: 'last' }, h('button', { class: 'text-button', type: 'button', 'aria-label': `Edit ${p.name}`, onclick: () => edit(p) }, 'Edit')));
    return row;
  });

  drawTicked();
  layout('products',
    h('div', { class: 'page-head' }, h('h1', {}, 'Products'), h('div', { class: 'actions' },
      products.length > 0 && downloadButton('Download products', () => '/admin/products.csv', 'products.csv'),
      h('button', { class: 'button', type: 'button', onclick: importList }, 'Import products'),
      h('button', { class: 'button primary', type: 'button', onclick: () => edit() }, 'Add product'))),
    products.length
      ? [count, searchBox('Search by name, brand, category or code', products, rows, { after: drawTicked }), h('div', { class: 'bulk' }, h('label', { class: 'check' }, all, tickedCount), tickedActions), table(['Product', 'SKU and SAP code', 'Category', 'Pack and MRP', 'Ordering', ''], rows, { editable: true })]
      : h('p', { class: 'empty' }, 'No products yet. Add them one at a time, or import your whole list from Excel.'));
}

// ---- Retailers ----

/** The ways this retailer can sign in at the moment. */
function waysIn({ email, phone, type, has_password: hasPassword }) {
  const { signIn } = account;
  if (type !== 'franchise') return [];
  return [signIn.email && email && 'Code by email', signIn.sms && phone && 'Code by SMS', signIn.password && hasPassword && 'Password'].filter(Boolean);
}

function shareDetails({ name, username, email, phone, password }) {
  const { signIn } = account;
  const contacts = [signIn.email && email, signIn.sms && phone].filter(Boolean);
  const details = [`${businessName}: place your orders here`, location.origin,
    contacts.length && `Sign in with ${contacts.join(' or ')}. We’ll send you a code.`,
    password && `Username: ${username}\nPassword: ${password}`].filter(Boolean).join('\n');
  const dialog = openDialog(h('div', { class: 'sheet' },
    h('h2', {}, `Sign-in details for ${name}`),
    h('p', {}, password ? 'Send these to the retailer now. For safety the password isn’t shown again, but you can set a new one at any time.' : 'Send these to the retailer.'),
    h('p', { class: 'details' }, details),
    h('div', { class: 'actions' },
      h('button', { class: 'button', type: 'button', onclick: () => dialog.close() }, 'Close'), copyButton('Copy details', details))), 'Sign-in details');
}

/** The usernames and passwords from an import, in a form that pastes back into Excel. */
function shareImported(credentials) {
  const sheet = [['Retailer', 'Username', 'Password'], ...credentials.map((c) => [c.name, c.username, c.password])];
  const dialog = openDialog(h('div', { class: 'sheet' },
    h('h2', {}, `Passwords for ${plural(credentials.length, 'retailer')}`),
    h('p', {}, 'Copy this list now and paste it into Excel. For safety the passwords aren’t shown again, but you can set new ones at any time.'),
    h('div', { class: 'scroll', tabindex: 0, role: 'group', 'aria-label': 'Passwords' },
      h('table', { class: 'plain' }, sheet.map((row, index) => h('tr', {}, row.map((cell) => h(index ? 'td' : 'th', {}, cell)))))),
    h('div', { class: 'actions' },
      h('button', { class: 'button', type: 'button', onclick: () => dialog.close() }, 'Close'),
      copyButton('Copy list', sheet.map((row) => row.join('\t')).join('\n')))), 'Passwords');
}

async function showRetailers() {
  const { retailers } = await api('/admin/retailers');

  function edit(retailer) {
    // Once codes can be sent, a password is only a fallback.
    const optional = account.signIn.email || account.signIn.sms;
    const password = input('password', retailer || optional ? '' : randomPassword(), { required: !retailer && !optional, minlength: 6, maxlength: 80, autocapitalize: 'none', spellcheck: 'false' });
    // How they sign in, which only franchise stores do.
    const login = h('div', { class: 'group-fields' },
      h('p', { class: 'hint' }, 'They can sign in with the email address or phone number. Order copies go to the email address.'),
      field(retailer ? 'Username' : 'Username (optional)', input('username', retailer?.username, { required: Boolean(retailer), maxlength: 80, autocapitalize: 'none', spellcheck: 'false' }), 'Used with the password. No spaces.'),
      field(retailer ? 'New password' : optional ? 'Password (optional)' : 'Password', password, retailer
        ? 'Leave empty to keep things as they are. A new one signs them out everywhere.' : 'At least 6 characters.'));
    const type = h('select', { id: 'f-type', name: 'type', value: retailer?.type ?? 'franchise', onchange: showLogin }, Object.entries(TYPES).map(([value, label]) => option(value, label)));
    function showLogin() {
      login.hidden = type.value !== 'franchise';
      password.required = !login.hidden && !retailer && !optional;
    }
    showLogin();
    const form = formDialog({
      title: retailer ? 'Edit retailer' : 'Add retailer',
      action: retailer ? 'Save changes' : 'Add retailer',
      fields: [
        field('Entity name', input('name', retailer?.name, { required: true, maxlength: 120 }), 'As in your customer master. They see it when they sign in.'),
        h('div', { class: 'pair' },
          field('Store type', type, 'Only franchise stores sign in. The other two are for uploaded orders.'),
          field('SO name', input('so_name', retailer?.so_name, { maxlength: 60, list: 'known-so' }), 'The sales officer who looks after this store.')),
        h('datalist', { id: 'known-so' }, [...new Set(retailers.map((r) => r.so_name).filter(Boolean))].sort().map((value) => h('option', { value }))),
        h('div', { class: 'pair' },
          field('SAP ship-to party', input('customer_code', retailer?.customer_code, { maxlength: 40 }), 'The shop’s own customer code in SAP.'),
          field('Sold-to party (optional)', input('sold_to', retailer?.sold_to, { maxlength: 40 }), 'Only if it’s different from the ship-to party.')),
        h('div', { class: 'pair' },
          field('Plant code', plantBox(retailer?.plant ?? '', 'Not set'), 'The SAP plant that supplies this shop.'),
          field('Nilgiris plant code', input('nilgiris_plant', retailer?.nilgiris_plant, { maxlength: 10 }), 'For products outside the focused MCs. Empty uses the one in Settings.')),
        h('div', { class: 'pair' },
          field('Cut-off time (optional)', input('cutoff', retailer?.cutoff, { type: 'time' }), 'Only if it’s different from the usual one.'),
          field('SFA store code (optional)', input('sfa_code', retailer?.sfa_code, { maxlength: 40 }), 'Only if the SFA app has a different code from the ship-to party.')),
        h('div', { class: 'pair' },
          field('Email', input('email', retailer?.email, { type: 'email', maxlength: 200 })),
          field('Phone', input('phone', retailer?.phone, { type: 'tel', maxlength: 40 }))),
        login,
        field('Address (optional)', h('textarea', { id: 'f-address', name: 'address', rows: 2, maxlength: 300, value: retailer?.address })),
        retailer && checkbox('active', 'Allowed to order', retailer.active === 1),
      ],
      save: async (values) => {
        const signsIn = values.type === 'franchise';
        if (!signsIn) delete values.password;
        const { username } = await api(retailer ? `/admin/retailers/${retailer.id}` : '/admin/retailers', { method: retailer ? 'PUT' : 'POST', body: { ...values, was: retailer } });
        return () => (signsIn && (values.password || !retailer) ? shareDetails({ ...values, username }) : toast(retailer ? 'Changes saved.' : `${values.name} added.`));
      },
      remove: retailer && isAdmin() && (() => formDialog({
        title: `Delete ${retailer.name}?`,
        action: 'Delete',
        danger: true,
        fields: [h('p', {}, 'They’re signed out and can’t order any more. Their past orders stay. This can’t be undone.')],
        save: async () => {
          await api(`/admin/retailers/${retailer.id}`, { method: 'DELETE' });
          return () => toast(`${retailer.name} deleted.`);
        },
      })),
    });
    const make = h('button', { class: 'button', type: 'button', onclick: () => { password.value = randomPassword(); } }, 'Generate');
    const holder = h('div', { class: 'joined' });
    password.replaceWith(holder);
    holder.append(password, make);

    if (!retailer) { // Suggest a username from the name until someone types their own.
      const { name, username } = form.elements;
      let own = false;
      username.addEventListener('input', () => { own = username.value !== ''; });
      name.addEventListener('input', () => {
        if (!own) username.value = name.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
      });
    }
  }

  const importList = () => importDialog({
    title: 'Import retailers',
    intro: 'Copy your rows from Excel or Google Sheets, with their headings, and paste them here. Use any of these headings: Ship-to party (or Customer code), Sold-to party, Plant code, Cut-off time, Entity name, Email, Phone, Address, Username, Password, Store type (Franchise, Chain or SFA), SO name, SFA store code, Nilgiris plant code. Retailers already here are matched by username or ship-to party, or by the same name if they have no ship-to party yet, and updated. Columns you leave out and empty cells stay as they are. Usernames you leave out are created. So are passwords, for anyone who can’t be sent a sign-in code. That takes a while for a long list, so keep this page open.',
    placeholder: 'Ship-to party, Plant code, Entity name, Email, Phone, Address\n100234, 1000, Sharma Stores, sharma@example.com, 98200 00000, Anna Nagar',
    save: async (pasted) => {
      // Scrambling 200 passwords can take minutes on a small server, and this reply is the only time they're shown.
      const { count, added, credentials } = await api('/admin/retailers/import', { method: 'POST', body: { table: pasted }, timeout: 300_000 });
      return () => {
        toast(`${plural(added, 'retailer')} added and ${count - added} updated.`);
        if (credentials.length) shareImported(credentials);
      };
    },
  });

  const rows = retailers.map((r) => {
    const row = h('tr', { class: !r.active && 'off' },
      h('td', { class: 'wide' }, h('b', {}, r.name), h('span', { class: 'sub' }, [TYPES[r.type], r.so_name && `SO ${r.so_name}`].filter(Boolean).join(', ')), r.address && h('span', { class: 'sub' }, r.address)),
      h('td', { class: 'code' }, r.customer_code || h('span', { class: 'sub' }, 'No ship-to party yet'),
        h('span', { class: 'sub' }, [r.sold_to && `Sold to ${r.sold_to}`, r.plant ? `Plant ${r.plant}` : 'No plant yet', r.nilgiris_plant && `Nilgiris ${r.nilgiris_plant}`, r.sfa_code && `SFA ${r.sfa_code}`, r.cutoff && `Cut-off ${r.cutoff}`].filter(Boolean).join(', '))),
      h('td', { class: 'wide' }, r.email, r.phone && h('span', { class: 'sub' }, r.phone)),
      h('td', {}, waysIn(r).join(', '), h('span', { class: 'sub' }, r.type === 'franchise' ? r.username : 'Orders are uploaded')),
      h('td', {}, !r.active ? badge('failed', 'Blocked') : waysIn(r).length || r.type !== 'franchise' ? badge('success', 'Can order') : badge('warning', 'No way to sign in')),
      h('td', { class: 'last' }, h('button', { class: 'text-button', type: 'button', 'aria-label': `Edit ${r.name}`, onclick: () => edit(r) }, 'Edit')));
    return row;
  });

  layout('retailers',
    h('div', { class: 'page-head' }, h('h1', {}, 'Retailers'), h('div', { class: 'actions' },
      h('a', { class: 'button', href: '#sos' }, 'Store and SO'),
      retailers.length > 0 && downloadButton('Download retailers', () => '/admin/retailers.csv', 'retailers.csv'),
      h('button', { class: 'button', type: 'button', onclick: importList }, 'Import retailers'),
      h('button', { class: 'button primary', type: 'button', onclick: () => edit() }, 'Add retailer'))),
    retailers.length
      ? [searchBox('Search retailers', retailers, rows, { search: createSearch(retailers, SHOP_FIELDS) }),
        table(['Retailer', 'SAP codes', 'Contact', 'Signs in with', 'Access', ''], rows, { editable: true })]
      : h('p', { class: 'empty' }, 'No retailers yet. Add them one at a time, or import your list from Excel. Then each one can sign in and order.'));
}

// ---- Settings ----

async function showSettings() {
  let [{ settings, mcs }, { staff }] = await Promise.all([api('/admin/settings'), api('/admin/staff')]);

  async function put(body) {
    ({ settings, mcs } = await api('/admin/settings', { method: 'PUT', body }));
    ({ businessName } = settings);
    document.title = `Admin, ${businessName}`;
    root.querySelector('.brand img').alt = businessName;
    setStatuses(settings.statuses);
    await refreshAccount();
  }

  /** One part of the page. Each saves by itself, so nothing typed in another part is lost. */
  function part(title, intro, { fields, action = 'Save changes', done = 'Changes saved.', save = put }) {
    const section = h('section', { class: 'settings-part' });
    function draw() {
      const error = h('p', { class: 'error', role: 'alert' });
      const button = h('button', { class: 'button primary', type: 'submit' }, action);
      const form = h('form', { onsubmit: (event) => {
        event.preventDefault();
        busy(button, async () => {
          await save(Object.fromEntries(new FormData(form)), form);
          draw().focus();
          toast(done);
        }, error);
      } }, fields(), error, h('div', { class: 'actions' }, button));
      section.replaceChildren(h('div', {}, h('h2', {}, title), h('p', { class: 'hint' }, intro)), form);
      return button;
    }
    draw();
    return section;
  }

  const number = (name, value, max) => input(name, value, { type: 'number', required: true, min: 1, max, inputmode: 'numeric' });
  const secret = (name, label, hint) => [
    field(label, input(name, '', { type: 'password', autocomplete: 'new-password', maxlength: 200, placeholder: settings.saved[name] ? 'Saved. Type a new one to replace it.' : '' }), hint),
    settings.saved[name] && checkbox(`remove-${name}`, 'Delete the saved one', false),
  ];

  const business = part('Business', 'The name is used in emails and the browser tab. The message is on the retailers’ sign-in page. The help details are shown there too, and when something goes wrong.', {
    fields() {
      const zones = new Set([settings.timeZone, ...(Intl.supportedValuesOf?.('timeZone') ?? [])]);
      return [
        field('Business name', input('businessName', settings.businessName, { required: true, maxlength: 60 })),
        field('Sign-in message', input('signInMessage', settings.signInMessage, { required: true, maxlength: 200 })),
        h('div', { class: 'pair' },
          field('Help phone (optional)', input('helpPhone', settings.helpPhone, { type: 'tel', maxlength: 40 })),
          field('Help email (optional)', input('helpEmail', settings.helpEmail, { type: 'email', maxlength: 200 }))),
        field('Time zone', h('select', { id: 'f-timeZone', name: 'timeZone', value: settings.timeZone }, [...zones].sort().map((zone) => option(zone, zone.replaceAll('_', ' ')))),
          'Decides the date on orders and daily totals.'),
      ];
    },
  });

  const email = part('Sending email', 'Where orders are emailed, and how. While sending is off, the Emails page shows what would go out.', {
    fields() {
      const groups = {
        off: h('div'),
        resend: h('div', { class: 'group-fields' }, secret('resendKey', 'Resend API key', 'From resend.com, under API keys. Verify your domain there first.')),
        smtp: h('div', { class: 'group-fields' },
          field('Mail server', input('smtpHost', settings.smtpHost, { maxlength: 200, placeholder: 'smtp.gmail.com' })),
          field('Port', number('smtpPort', settings.smtpPort, 65535), 'Usually 465 or 587.'),
          field('Mailbox username', input('smtpUser', settings.smtpUser, { maxlength: 200 })),
          secret('smtpPassword', 'Mailbox password', 'Google accounts need an App Password.')),
      };
      const service = h('select', { id: 'f-emailService', name: 'emailService', value: settings.emailService, onchange: show },
        option('off', 'Off'), option('resend', 'Resend'), option('smtp', 'My own mailbox (SMTP)'));
      function show() { for (const [key, group] of Object.entries(groups)) group.hidden = key !== service.value; }
      show();
      return [
        field('Send orders to', input('orderEmailTo', settings.orderEmailTo, { maxlength: 500 }), 'Separate several addresses with commas.'),
        field('Send from', input('emailFrom', settings.emailFrom, { maxlength: 200 })),
        field('Send with', service), Object.values(groups),
      ];
    },
    async save(values) {
      const remove = ['resendKey', 'smtpPassword'].filter((name) => values[`remove-${name}`]);
      await put({ ...values, remove });
    },
  });

  const wording = part('Email wording', 'You can use {number}, {retailer}, {date} and {business}. They’re filled in for each order.', {
    fields: () => [
      field('Subject of the order email', input('orderSubject', settings.orderSubject, { required: true, maxlength: 150 })),
      field('Subject of the retailer’s copy', input('copySubject', settings.copySubject, { required: true, maxlength: 150 })),
      field('Message in the retailer’s copy', h('textarea', { id: 'f-copyMessage', name: 'copyMessage', rows: 3, required: true, maxlength: 1000, value: settings.copyMessage })),
    ],
  });

  const delivery = part('Delivery and cut-off', 'When retailers’ orders are delivered. The sales team can order for the next delivery day at any time.', {
    fields: () => [
      field('Cut-off time', input('orderCutoff', settings.orderCutoff, { type: 'time' }), 'Orders placed before this are delivered on the next delivery day. Leave it empty for no cut-off. A retailer can have a different one under Retailers, Edit.'),
      field('After the cut-off', h('select', { id: 'f-afterCutoff', name: 'afterCutoff', value: settings.afterCutoff },
        option('next', 'Take orders for the delivery day after that'), option('closed', 'Stop retailers ordering until midnight'))),
      h('div', { class: 'field', role: 'group', 'aria-label': 'Delivery days' }, h('b', {}, 'Delivery days'),
        h('div', { class: 'days' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label, index) =>
          checkbox(`day-${(index + 1) % 7}`, label, settings.deliveryDays.includes((index + 1) % 7))))),
    ],
    save: ({ orderCutoff, afterCutoff, ...days }) => put({ orderCutoff, afterCutoff, deliveryDays: Object.keys(days).map((name) => Number(name.slice(4))) }),
  });

  const sap = part('SAP file', 'What goes in each column of the file from Orders, Download for SAP. Ship-to party and plant come from the retailer, and Article from the product.', {
    fields: () => [
      h('div', { class: 'pair' },
        field('Doc type', input('sapDocType', settings.sapDocType, { required: true, maxlength: 10 })),
        field('Sales organisation', input('sapSalesOrg', settings.sapSalesOrg, { required: true, maxlength: 10 }))),
      h('div', { class: 'pair' },
        field('Distribution channel', input('sapChannel', settings.sapChannel, { required: true, maxlength: 10 })),
        field('Division', input('sapDivision', settings.sapDivision, { required: true, maxlength: 10 }))),
      h('div', { class: 'pair' },
        field('Description column', input('sapDescription', settings.sapDescription, { maxlength: 40 })),
        field('Text column', input('sapText', settings.sapText, { maxlength: 40 }), 'You can use {so} for the SO name, {expiry} for the PO expiry date, {reference} and {number}.')),
      field('Date column', h('select', { id: 'f-sapDate', name: 'sapDate', value: settings.sapDate }, option('order', 'The day it was ordered'), option('delivery', 'The delivery day'))),
      field('PO number', input('sapPo', settings.sapPo, { required: true, maxlength: 60 }), 'You can use {customer}, {day}, {channel} and {number}, the order number. {day} is the date the way Excel counts it, such as 46178. A shop’s second order of the day gets -2 at the end, unless you use {number}. A chain’s own PO number is always used as it is.'),
      field('PO number for SFA orders', h('select', { id: 'f-sapSfaPo', name: 'sapSfaPo', value: settings.sapSfaPo }, option('reference', 'The SFA order number'), option('usual', 'The usual PO number, as above'))),
      field('Plants', h('textarea', { id: 'f-plants', name: 'plants', rows: 6, maxlength: 5000, value: settings.plants.map(({ code, name }) => `${code} ${name}`.trim()).join('\n') }), 'One on each line: the plant code, then its name. You can paste the two columns from Excel.'),
    ],
  });

  const focused = part('Focused MCs and the Nilgiris file', 'Products in the MCs you tick go in BrandBridge’s SAP file, with everything above. All other products go in a second file, with the Nilgiris codes here. While nothing is ticked there’s one file, BrandBridge’s.', {
    fields() {
      const names = new Map([...settings.focusedMcs.map((name) => ({ name, products: 0 })), ...mcs].map((mc) => [mc.name.toLowerCase(), mc]));
      const ticked = new Set(settings.focusedMcs.map((name) => name.toLowerCase()));
      return [
        h('div', { class: 'field', role: 'group', 'aria-label': 'Focused MCs' }, h('b', {}, 'Focused MCs'),
          names.size ? h('div', { class: 'mcs' }, [...names].sort(([a], [b]) => a.localeCompare(b)).map(([key, { name, products }]) =>
            h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'mc', value: name, checked: ticked.has(key) }), h('span', {}, name, h('span', { class: 'sub' }, plural(products, 'product'))))))
            : h('p', { class: 'hint' }, 'They’re listed here once your products have a Category (MC).')),
        h('div', { class: 'pair' },
          field('Nilgiris sales organisation', input('nilgirisSalesOrg', settings.nilgirisSalesOrg, { maxlength: 10 }), 'Needed before the Nilgiris file can be made.'),
          field('Nilgiris plant code', input('nilgirisPlant', settings.nilgirisPlant, { maxlength: 10 }), 'For stores without one of their own under Retailers.')),
        h('div', { class: 'pair' },
          field('Doc type', input('nilgirisDocType', settings.nilgirisDocType, { maxlength: 10, placeholder: settings.sapDocType })),
          field('Distribution channel', input('nilgirisChannel', settings.nilgirisChannel, { maxlength: 10, placeholder: settings.sapChannel })),
          field('Division', input('nilgirisDivision', settings.nilgirisDivision, { maxlength: 10, placeholder: settings.sapDivision }))),
        h('p', { class: 'hint' }, 'Doc type, channel and division are the same as BrandBridge’s while they’re empty.'),
      ];
    },
    save: ({ mc, ...values }, form) => put({ ...values, focusedMcs: [...form.querySelectorAll('[name=mc]:checked')].map((box) => box.value) }),
  });

  function editPerson(person) {
    const secretBox = input('password', person ? '' : randomPassword(10), { required: !person, minlength: 8, maxlength: 200, autocapitalize: 'none', spellcheck: 'false' });
    formDialog({
      title: person ? 'Edit team member' : 'Add team member',
      action: person ? 'Save changes' : 'Add team member',
      fields: [
        field('Name', input('name', person?.name, { required: true, maxlength: 60 }), 'Shown on the orders they place.'),
        field('Can do', h('select', { id: 'f-role', name: 'role', value: person?.role ?? 'sales' },
          option('sales', 'Sales manager: orders for any retailer, uploads, products, retailers, SAP file'), option('warehouse', 'Warehouse: see orders, change their status, SAP file'))),
        field('Username', input('username', person?.username, { required: true, maxlength: 80, autocapitalize: 'none', spellcheck: 'false' })),
        field(person ? 'New password' : 'Password', secretBox, person ? 'Leave empty to keep the current one. A new one signs them out everywhere.' : 'At least 8 characters.'),
        person && checkbox('active', 'Allowed to sign in', person.active === 1),
      ],
      save: async (values) => {
        await api(person ? `/admin/staff/${person.id}` : '/admin/staff', { method: person ? 'PUT' : 'POST', body: values });
        setup.team = true;
        return () => {
          if (!values.password) return toast('Changes saved.');
          const details = [`${businessName} admin area`, `${location.origin}/admin`, `Username: ${values.username}\nPassword: ${values.password}`].join('\n');
          const dialog = openDialog(h('div', { class: 'sheet' }, h('h2', {}, `Sign-in details for ${values.name}`),
            h('p', {}, 'Send these to them now. For safety the password isn’t shown again.'), h('p', { class: 'details' }, details),
            h('div', { class: 'actions' }, h('button', { class: 'button', type: 'button', onclick: () => dialog.close() }, 'Close'), copyButton('Copy details', details))), 'Sign-in details');
        };
      },
    });
  }
  const team = h('section', { class: 'settings-part' },
    h('div', {}, h('h2', {}, 'Team'), h('p', { class: 'hint' }, 'Logins for the sales team and the warehouse. They sign in on this same admin page, with a username. Only you can change settings, delete things or manage the team.')),
    h('div', { class: 'team' },
      staff.length ? h('ul', { class: 'mail-list' }, staff.map((person) => h('li', {},
        h('div', {}, h('b', {}, person.name), h('span', { class: 'sub' }, [ROLES[person.role], person.username, !person.active && 'blocked'].filter(Boolean).join(', '))),
        h('button', { class: 'button', type: 'button', 'aria-label': `Edit ${person.name}`, onclick: () => editPerson(person) }, 'Edit')))) : h('p', {}, 'Nobody yet.'),
      h('div', { class: 'actions' }, h('button', { class: 'button primary', type: 'button', onclick: () => editPerson() }, 'Add team member'))));

  const orders = part('Orders', 'Numbering, limits and the steps an order goes through.', {
    fields() {
      const steps = h('ol', { class: 'steps' });
      const step = ({ key = '', label = '' }) => {
        const fixed = { new: 'Every order starts here.', cancelled: 'Left out of daily totals.' }[key];
        const row = h('li', {},
          h('input', { value: label, required: true, maxlength: 30, 'aria-label': 'Step name', autocomplete: 'off' }),
          fixed ? h('span', { class: 'hint' }, fixed)
            : h('button', { class: 'text-button', type: 'button', 'aria-label': `Remove ${label || 'step'}`, onclick: () => row.remove() }, 'Remove'));
        row.dataset.key = key;
        return row;
      };
      steps.append(...settings.statuses.map(step));
      const add = h('button', { class: 'button', type: 'button', onclick: () => {
        const row = step({});
        steps.lastElementChild.before(row);
        row.querySelector('input').focus();
      } }, 'Add step');
      return [
        field('Next order number', number('nextOrderNumber', settings.nextOrderNumber, 1_000_000_000), 'Numbers go up by one from here. They can’t go back, so no two orders share a number.'),
        field('Largest quantity of one product', number('maxQuantity', settings.maxQuantity, 1_000_000)),
        h('div', { class: 'field', role: 'group', 'aria-label': 'Order steps' }, h('b', {}, 'Order steps'), steps, h('div', {}, add)),
      ];
    },
    async save({ nextOrderNumber, maxQuantity }, form) {
      const statuses = [...form.querySelectorAll('.steps li')].map((row) => ({ key: row.dataset.key, label: row.querySelector('input').value }));
      // Sent only if changed, because an order placed meanwhile would already have used it.
      await put({ maxQuantity, statuses, ...(Number(nextOrderNumber) === settings.nextOrderNumber ? {} : { nextOrderNumber }) });
    },
  });

  const codes = part('Retailer sign-in', 'Retailers type their email address or phone number and get a one-time code. Codes by email start once emails are being sent.', {
    fields() {
      const group = h('div', { class: 'group-fields' },
        secret('msg91Key', 'MSG91 auth key', 'From msg91.com, under Authkey.'),
        field('MSG91 template ID', input('msg91Template', settings.msg91Template, { maxlength: 100 }), 'The OTP template approved for your DLT registration. It holds the wording of the SMS.'));
      const service = h('select', { id: 'f-smsService', name: 'smsService', value: settings.smsService, onchange: show },
        option('off', 'Off'), option('msg91', 'MSG91'));
      function show() { group.hidden = service.value === 'off'; }
      show();
      return [
        checkbox('emailCodes', 'Send codes by email', settings.emailCodes),
        field('Send codes by SMS with', service), group,
        checkbox('passwordSignIn', 'Let retailers use a password instead', settings.passwordSignIn),
        field('Minutes a code works', number('codeMinutes', settings.codeMinutes, 60)),
        field('Country code for phone numbers', input('countryCode', settings.countryCode, { required: true, maxlength: 5, inputmode: 'numeric' }), 'Added to numbers typed without one. India is 91.'),
        field('Subject of the code email', input('codeSubject', settings.codeSubject, { required: true, maxlength: 150 }), 'You can use {code}, {business} and {minutes}.'),
        field('Message in the code email', h('textarea', { id: 'f-codeMessage', name: 'codeMessage', rows: 3, required: true, maxlength: 1000, value: settings.codeMessage })),
      ];
    },
    async save(values) {
      await put({
        ...values, emailCodes: Boolean(values.emailCodes), passwordSignIn: Boolean(values.passwordSignIn),
        remove: values['remove-msg91Key'] ? ['msg91Key'] : [],
      });
    },
  });

  const testCode = part('Test a sign-in code', 'Sends a code to you, to check that they arrive. It doesn’t sign anyone in. If it can’t be sent, the reason is shown here.', {
    action: 'Send test code',
    done: 'Sent. It should arrive within a minute.',
    fields: () => [field('Your email or phone number', input('contact', '', { required: true, maxlength: 200 }))],
    save: (values) => api('/admin/test-code', { method: 'POST', body: values }),
  });

  const staying = part('Staying signed in', 'How long before someone has to sign in again. Applies from their next sign-in.', {
    fields: () => [
      field('Days for retailers', number('retailerDays', settings.retailerDays, 365)),
      field('Days for you', number('adminDays', settings.adminDays, 365)),
    ],
  });

  const password = part('Admin password', 'Changing it signs out every other browser that’s using the admin area.', {
    action: 'Change password',
    done: 'Password changed.',
    fields() {
      const box = (name, label, autocomplete, hint) =>
        field(label, h('input', { id: `f-${name}`, name, type: 'password', required: true, maxlength: 200, autocomplete }), hint);
      return [
        box('current', 'Current password', 'current-password'),
        box('next', 'New password', 'new-password', 'At least 10 characters.'),
        box('repeat', 'Repeat the new password', 'new-password'),
      ];
    },
    async save({ current, next, repeat }) {
      if (next !== repeat) throw new ApiError('SIGN-11', 'The two new passwords don’t match.');
      await api('/admin/password', { method: 'POST', body: { current, next } });
    },
  });

  layout('settings', h('div', { class: 'page-head' }, h('h1', {}, 'Settings')), business, team, delivery, sap, focused, email, wording, codes, testCode, orders, staying, password);
}

// ---- Help ----

async function showHelp() {
  const { problems } = await api('/admin/problems');
  const list = Object.entries(ERRORS).map(([code, [, meaning, fix]]) => ({ code, group: GROUPS[code.split('-')[0]], meaning, fix }));
  const rows = list.map((e) => h('tr', {},
    h('td', { class: 'code nowrap' }, e.code), h('td', { class: 'wide' }, h('b', {}, e.meaning), h('span', { class: 'sub' }, e.fix))));
  const groups = [...groupBy(list, (e) => e.group)].map(([name, errors]) => {
    const grid = table(['Code', 'What it means and what to do'], errors.map((e) => rows[list.indexOf(e)]));
    grid.classList.add('codes');
    return h('section', { class: 'group' }, h('h3', {}, name), grid);
  });
  const byWords = createSearch(list, [['meaning', 2], ['fix', 1], ['group', 1]]);
  /** A code, or the start of one, finds exactly that. Anything else is looked for in the explanations. */
  function find(typed) {
    const plain = (code) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const start = plain(typed).replace(/^([A-Z]+)([1-9])$/, '$10$2'); // "ord 7" means ORD-07.
    const codes = list.filter((e) => plain(e.code).startsWith(start));
    return codes.length ? codes : byWords(typed);
  }
  const none = h('p', { class: 'empty', hidden: true }, 'No code fits. Try fewer words, or only the letters, such as ORD.');

  function problem({ ref, code, place, who, detail, created_at: at }) {
    const [summary] = detail.split('\n');
    return h('details', { class: 'past' },
      h('summary', {}, h('span', { class: 'serial' }, ref), h('span', { class: 'past-when' }, `${formatDate(at)}, ${formatTime(at)}`, h('span', { class: 'sub' }, summary)), codeMark(code)),
      h('p', { class: 'slip-meta' }, [place, who].filter(Boolean).join(', ')),
      h('pre', { class: 'details' }, detail),
      h('div', { class: 'actions' }, copyButton('Copy details', `${code}, reference ${ref}\n${at}\n${place}\n${who}\n\n${detail}`)));
  }

  layout('help',
    h('div', { class: 'page-head' }, h('h1', {}, 'Help')),
    h('section', { class: 'group' }, h('h2', {}, 'Recent problems'),
      h('p', { class: 'summary' }, 'Unexpected failures and outages from the last 30 days, newest first. When someone reads out a reference, find it here and send its details to whoever looks after the portal.'),
      problems.length ? h('div', { class: 'past-list' }, problems.map(problem)) : h('p', { class: 'notice success' }, 'No problems in the last 30 days.')),
    h('section', { class: 'group' }, h('h2', {}, 'Error codes'),
      h('p', { class: 'summary' }, 'Every message about a problem ends with a code. Look it up here to see what it means and what to do.'),
      searchBox('Search by code or words', list, rows, { search: find, after() {
        for (const group of groups) group.hidden = !group.querySelector('tbody tr:not([hidden])');
        none.hidden = groups.some((group) => !group.hidden);
      } }),
      h('div', { class: 'code-groups' }, groups), none));
}

// ---- Start ----

const signedOut = () => new ApiError('SIGN-01', 'You’ve been signed out. Sign in to continue.');

function handleError(error, carryOn = route) {
  for (const dialog of document.querySelectorAll('dialog')) dialog.close();
  if (error.status !== 401) return showProblem(error, { carryOn });
  // The server accepted the sign-in, but the browser didn't keep it.
  if (justSignedIn) return showSignIn(new ApiError('SIGN-12', 'Your browser isn’t keeping you signed in. Allow cookies for this site in its settings, then sign in again.'));
  // Somebody who was at work gets told. A first visit just shows the sign-in page.
  return showSignIn(root.querySelector('.top') ? signedOut() : undefined);
}

async function route() {
  try {
    await refreshAccount();
    const page = location.hash.slice(1);
    if (PAGES[page] && !PAGES[page]()) location.replace('#orders');
    await ({ '#upload': showUpload, '#totals': showTotals, '#sos': showSos, '#products': showProducts, '#retailers': showRetailers, '#emails': showEmails, '#settings': showSettings, '#help': showHelp }[location.hash] ?? showOrders)();
    settled();
  } catch (error) {
    await handleError(error);
  }
}

window.addEventListener('hashchange', async () => {
  for (const dialog of document.querySelectorAll('dialog')) dialog.close();
  await route();
  window.scrollTo(0, 0);
});
async function start() {
  try {
    const [config, state] = await Promise.all([api('/config'), api('/admin/setup')]);
    setup = state;
    ({ businessName } = config);
    setStatuses(config.statuses);
    rememberPortal(config);
    document.title = businessName ? `Admin, ${businessName}` : 'Admin';
  } catch (error) {
    return handleError(error, start);
  }
  if (setup.needed) showSetup(); else await route();
}

watch('Changes can’t be saved until you’re back online.');
openPage(start);
