import { api, ApiError, crashed } from './api.js';
import { bridge } from './bridge.js';
import { busy, h, helpLine, logo, toast } from './common.js';

/** The business name and who to ask for help. Kept on this device, so they're known without internet too. */
export const portal = { businessName: '', help: {} };
const KEPT = 'portal';
try { Object.assign(portal, JSON.parse(localStorage.getItem(KEPT))); } catch { /* Nothing kept yet. */ }

export function rememberPortal({ businessName, help }) {
  Object.assign(portal, { businessName, help });
  try { localStorage.setItem(KEPT, JSON.stringify(portal)); } catch { /* Private browsing. */ }
}

/** What each full-page message says. Anything not listed shows the error's own message. */
const WAITING = 'This page carries on by itself.';
const SCREENS = {
  'NET-01': ['No internet connection', `Turn on mobile data or Wi-Fi. ${WAITING}`],
  'NET-02': ['Can’t reach the portal', `The internet may be weak here, or the portal may be down. ${WAITING}`],
  'NET-03': ['This is taking too long', `The internet may be weak here. ${WAITING}`],
  'NET-04': ['The portal is starting', `This can take up to a minute after a quiet spell. ${WAITING}`],
  'NET-05': ['Your Wi-Fi may need you to sign in', 'Open another website first and sign in to the Wi-Fi, or use mobile data.'],
  'SYS-02': ['The portal can’t reach its records', `Orders you’ve placed are safe. ${WAITING}`],
  'SYS-01': ['Something went wrong', 'It has been noted for the people who look after the portal. Try again in a minute.'],
  'APP-01': ['Something went wrong', 'Try again. If it keeps happening, mention the code below when you ask for help.'],
};
SCREENS['SYS-07'] = SCREENS['SYS-02'];
SCREENS['SYS-08'] = SCREENS['SYS-02'];

const root = () => document.getElementById('app');
const drawing = (state) => {
  const holder = document.createElement('template');
  holder.innerHTML = bridge(state);
  return holder.content.firstElementChild;
};

function show({ state, title, text, extra, button, code }) {
  document.body.classList.remove('slip-open');
  root().replaceChildren(h('main', { class: 'screen' },
    portal.businessName ? Object.assign(logo(portal.businessName), { className: 'screen-logo' }) : '',
    drawing(state),
    h('h1', { tabindex: -1 }, title), h('p', {}, text), Boolean(extra) && h('p', { class: 'screen-extra' }, extra),
    button, code && helpLine(portal.help, 'Still stuck?'), code && h('p', { class: 'screen-code' }, code)));
  root().querySelector('h1').focus();
  drawBar();
}

let tries = 0;
let waiting = 0;
let stopWaiting = () => {};

/** The page is working again. */
export function settled() {
  tries = 0;
  stopWaiting();
  drawBar();
}

/** Checks now and then, and as soon as the internet is back, whether the portal answers. Then calls `carryOn`. */
function keepTrying(carryOn, { land }) {
  stopWaiting();
  const turn = ++waiting;
  let timer;
  const later = () => { clearTimeout(timer); timer = setTimeout(check, Math.min(3000 * 2 ** tries, 30_000)); };
  async function check() {
    if (turn !== waiting) return;
    if (document.hidden) return later(); // Nobody is looking, so don't keep the server awake.
    tries += 1;
    try {
      await api('/config', { repeat: false, timeout: 60_000 });
    } catch {
      if (turn === waiting) later();
      return;
    }
    if (turn !== waiting) return;
    stopWaiting();
    const picture = land && root().querySelector('.bridge');
    if (picture) {
      picture.setAttribute('class', 'bridge joined');
      await new Promise((resolve) => { setTimeout(resolve, 450); }); // Lets the last piece land.
    }
    carryOn();
  }
  const now = () => { tries = 0; check(); };
  const seen = () => { if (!document.hidden) now(); };
  window.addEventListener('online', now);
  document.addEventListener('visibilitychange', seen);
  stopWaiting = () => {
    waiting += 1;
    clearTimeout(timer);
    window.removeEventListener('online', now);
    document.removeEventListener('visibilitychange', seen);
    stopWaiting = () => {};
  };
  later();
}

/** Fills the page with what went wrong. `carryOn` draws the page again; `extra` is one more line for the visitor. */
export async function showProblem(thrown, { carryOn = () => location.reload(), extra } = {}) {
  const error = thrown instanceof ApiError ? thrown : await crashed(thrown);
  const [title, text] = SCREENS[error.code] ?? ['Something went wrong', error.message];
  const button = h('button', { class: 'button primary', type: 'button', onclick: () => busy(button, async () => {
    if (error.connection) await carryOn(); else location.reload();
  }) }, 'Try again');
  show({
    state: error.code === 'NET-04' ? 'joining' : 'gap', title, text, extra, button,
    code: error.ref ? `${error.code}, reference ${error.ref}` : error.code,
  });
  if (error.connection && error.code !== 'NET-05') keepTrying(carryOn, { land: error.code.startsWith('NET-') }); else stopWaiting();
}

/** Runs the page's first steps, and says what's happening if they take a while. */
export async function open(start) {
  if (portal.businessName) document.title = portal.businessName;
  const slow = setTimeout(() => show({
    state: 'joining', title: 'Opening the portal', text: 'It rests when nobody is using it. This can take up to a minute.',
  }), 3500);
  try { await start(); } finally { clearTimeout(slow); }
}

// ---- The bar across the top while there's no internet ----

const bar = h('div', { class: 'offline-bar', role: 'status', hidden: true });
let offlineMessage = '';

function drawBar() {
  const hidden = navigator.onLine !== false || Boolean(document.querySelector('.screen'));
  bar.hidden = hidden;
  bar.replaceChildren(hidden ? '' : h('p', {}, h('b', {}, 'No internet.'), ` ${offlineMessage} `, h('span', { class: 'error-code' }, 'NET-01')));
  // The parts of the page that stick to the top make room for it.
  document.body.style.setProperty('--offline-bar', `${bar.offsetHeight}px`);
}

/** Watches the connection and the page itself. `message` says what still works without internet. */
export function watch(message) {
  offlineMessage = message;
  document.body.prepend(bar);
  drawBar();
  window.addEventListener('offline', drawBar);
  window.addEventListener('resize', drawBar);
  window.addEventListener('online', () => {
    const was = !bar.hidden;
    drawBar();
    if (was) toast('You’re back online.');
  });

  // Errors nothing else caught. Ones from browser extensions aren't about the portal.
  const ours = (error) => String(error?.stack ?? '').includes(location.origin);
  const report = async (error) => { if (ours(error) && !(error instanceof ApiError)) toast(await crashed(error)); };
  window.addEventListener('error', (event) => { report(event.error); });
  window.addEventListener('unhandledrejection', (event) => { report(event.reason); });

  // Keeps a copy of the portal's own files, so the page opens without internet.
  navigator.serviceWorker?.register('/sw.js').catch(() => {});
}
