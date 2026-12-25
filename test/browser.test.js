import assert from 'node:assert/strict';
import test from 'node:test';

// The browser's own things these two files need.
globalThis.window = { addEventListener() {} };
const network = { onLine: true };
Object.defineProperty(globalThis, 'navigator', { value: network, configurable: true });
const { api } = await import('../public/js/api.js');
const { readList } = await import('../public/js/read-list.js');
const { groupBy } = await import('../public/js/common.js');

/** Answers each request with the next of `answers`. Returns how many were asked for. */
function answerWith(t, ...answers) {
  const seen = { count: 0 };
  t.mock.method(globalThis, 'fetch', async (url, { signal } = {}) => {
    const answer = answers[Math.min(seen.count, answers.length - 1)];
    seen.count += 1;
    if (answer === 'hang') return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); });
    if (answer === 'fail') throw new TypeError('Failed to fetch');
    const [status, body, type = 'application/json'] = answer;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': type } });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const end = setInterval(() => t.mock.timers.tick(1000), 1);
  t.after(() => clearInterval(end));
  return seen;
}

test('each kind of connection problem has its own code', async (t) => {
  t.after(() => { network.onLine = true; });
  const cases = [['fail', 'NET-02'], ['hang', 'NET-03'], [[502, '<html>Bad Gateway</html>', 'text/html'], 'NET-04'], [[200, '<html>Free Wi-Fi</html>', 'text/html'], 'NET-05']];
  for (const [answer, code] of cases) {
    await t.test(code, async (each) => {
      answerWith(each, answer);
      await assert.rejects(api('/me', { method: 'POST' }), (error) => error.code === code && error.connection);
    });
  }
  await t.test('NET-01', async (each) => {
    network.onLine = false;
    const seen = answerWith(each, 'fail');
    await assert.rejects(api('/me'), { code: 'NET-01' });
    assert.equal(seen.count, 1);
  });
});

test('reading is tried again by itself, and saving only when that’s harmless', async (t) => {
  await t.test('reading', async (each) => {
    const seen = answerWith(each, [502, 'waking up', 'text/html'], 'fail', [200, { ok: 1 }]);
    assert.deepEqual(await api('/me'), { ok: 1 });
    assert.equal(seen.count, 3);
  });
  await t.test('saving', async (each) => {
    const seen = answerWith(each, 'fail', [200, { ok: 1 }]);
    await assert.rejects(api('/admin/products', { method: 'POST', body: {} }), { code: 'NET-02' });
    assert.equal(seen.count, 1);
  });
  await t.test('placing an order', async (each) => {
    const seen = answerWith(each, 'fail', [201, { order: {} }]);
    assert.deepEqual(await api('/orders', { method: 'POST', body: {}, repeat: true }), { order: {} });
    assert.equal(seen.count, 2);
  });
  await t.test('a refusal is never repeated', async (each) => {
    const seen = answerWith(each, [409, { error: 'Gone', code: 'ORD-04', unavailable: [3] }]);
    await assert.rejects(api('/orders', { method: 'POST', body: {}, repeat: true }), (error) => error.code === 'ORD-04' && error.body.unavailable[0] === 3 && !error.connection);
    assert.equal(seen.count, 1);
  });
});

test('a download gives the file, or says why not', async (t) => {
  await t.test('works', async (each) => {
    answerWith(each, [200, 'Order,Date', 'text/csv; charset=utf-8']);
    assert.equal(await (await api('/x.csv', { file: 'text/csv' })).text(), 'Order,Date');
  });
  await t.test('signed out', async (each) => {
    answerWith(each, [401, { error: 'Signed out', code: 'SIGN-01' }]);
    await assert.rejects(api('/x.csv', { file: 'text/csv' }), { code: 'SIGN-01', status: 401 });
  });
});

test('lists are read however Excel saved them, and other files are refused', async () => {
  const read = (...bytes) => readList(new Blob([Uint8Array.from(bytes.flat())]));
  const utf16 = (text) => [0xff, 0xfe, ...Buffer.from(text, 'utf16le')];
  assert.equal(await read([...Buffer.from('Name,MRP\nCafé,₹45')]), 'Name,MRP\nCafé,₹45');
  assert.equal(await read([...Buffer.from('Name\nCaf'), 0xe9]), 'Name\nCafé', 'plain CSV from older Excel');
  assert.equal(await read(utf16('Name\tMRP')), 'Name\tMRP', 'Unicode Text');
  await assert.rejects(read(0x50, 0x4b, 3, 4), { code: 'IMP-11' });
  await assert.rejects(read(0xd0, 0xcf, 0x11, 0xe0), { code: 'IMP-11' });
  await assert.rejects(read(1, 0, 2, 0), { code: 'IMP-12' });
  await assert.rejects(read(), { code: 'IMP-12' });
  await assert.rejects(readList(new Blob(['x'.repeat(900_001)])), { code: 'IMP-12' });
});

test('grouping keeps the order things came in', () => {
  assert.deepEqual([...groupBy([3, 1, 4, 1, 5], (n) => n % 2)], [[1, [3, 1, 1, 5]], [0, [4]]]);
});

test('the offline copy: newest files first, the saved ones when the server can’t answer, and never any data', async (t) => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const listeners = {};
  let network;
  const files = ['/', '/admin', '/js/a.js', '/brand/logo.png'];
  runInNewContext(`const VERSION = 'v'; const FILES = ${JSON.stringify(files)};\n${readFileSync('public/sw.js', 'utf8')}`, {
    URL, Promise, setTimeout, location: { origin: 'https://portal.test' }, fetch: async () => network(),
    caches: { match: async (path) => (files.includes(path) ? { text: `saved ${path}`, status: 200, clone() { return this; } } : undefined) },
    self: { addEventListener: (name, run) => { listeners[name] = run; } },
  });
  const ask = async (path, { method = 'GET', mode = 'cors' } = {}) => {
    let answer = 'left to the browser';
    listeners.fetch({ request: { url: new URL(path, 'https://portal.test').href, method, mode }, respondWith: (value) => { answer = value; } });
    return (await answer).text ?? answer;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fresh = () => ({ status: 200, text: 'fresh' });

  network = fresh;
  assert.equal(await ask('/js/a.js'), 'fresh');
  assert.equal(await ask('/brand/logo.png'), 'saved /brand/logo.png');
  for (const answer of [() => { throw new TypeError('offline'); }, () => ({ status: 502, text: 'Bad Gateway' })]) {
    network = answer;
    assert.equal(await ask('/js/a.js'), 'saved /js/a.js');
    assert.equal(await ask('/', { mode: 'navigate' }), 'saved /');
    assert.equal(await ask('/admin', { mode: 'navigate' }), 'saved /admin');
  }
  network = fresh;
  for (const path of ['/api/me', 'https://elsewhere.test/js/a.js', '/healthz']) assert.equal(await ask(path), 'left to the browser');
  assert.equal(await ask('/js/a.js', { method: 'POST' }), 'left to the browser');
});
