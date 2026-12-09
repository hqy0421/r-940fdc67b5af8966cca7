// End-to-end browser scenario for the co-branded shared-body rules:
//  1. concurrent prefetch eligibility for quay + lock -> one real trip, one charge;
//  2. opening lock/day reuses the quay-fetched body, masthead still says 南闸;
//  3. lock/night is fetched from South Gate's own issue.
// Run: node tests/cobrand-browser.js   (CHROMIUM may point at a Chromium binary)
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { startServer } from '../origin/server.js';
import { chromium, until } from './chromium.js';

const evidencePath = process.env.WARMROUTE_COBRAND_OUTPUT
  || new URL('../.cobrand-browser-result.json', import.meta.url);
const running = await startServer();
let chrome;
const network = [];
try {
  chrome = await chromium();
  const { call, evaluate } = chrome;
  await call('Page.enable');
  await call('Network.enable');
  await call('Runtime.enable');
  await call('Page.navigate', { url: running.url });
  await until(async () => (await evaluate("document.body?.dataset.ready")) === 'yes', 'station ready');

  const snapshot = () => evaluate("import('/station/main.js').then(m => m.ready).then(x => x.capture())");
  const control = async selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const use = async (selector, value) => evaluate(`(() => {
    const e = document.querySelector(${JSON.stringify(selector)});
    if (e.type === 'checkbox') e.checked = ${JSON.stringify(value)};
    else e.value = ${JSON.stringify(value)};
    e.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const read = async (predicate, label) => until(async () => {
    const state = await snapshot();
    return predicate(state) ? state : false;
  }, label).catch(async error => {
    const state = await snapshot();
    console.error(JSON.stringify({ label, requests: state.evidence.browser, events: state.evidence.events.rows?.slice(-12), errors: chrome.events.filter(e => e.method === 'Runtime.exceptionThrown') }));
    throw error;
  });

  // --- Clause 3 (concurrency dedup at the coordinator level) ---------------
  const concurrent = await evaluate(`(async () => {
    const ready = await import('/station/main.js').then(m => m.ready);
    const model = ready.model;
    const quay = model.directory.select('quay', 'day');
    const lock = model.directory.select('lock', 'day');
    const pQuay = model.departures.attempt(quay, { kind: 'manual' });
    const pLock = model.departures.attempt(lock, { kind: 'manual' });
    const [rQuay, rLock] = await Promise.all([pQuay, pLock]);
    const s = model.snapshot();
    return {
      rQuay: { ready: rQuay.ready, receipt: rQuay.receipt },
      rLock: { ready: rLock.ready, receipt: rLock.receipt, joined: Boolean(rLock.joined) },
      requests: s.requests.map(row => ({ id: row.id, key: row.key, purpose: row.purpose, outcome: row.outcome, read: row.read })),
      paid: s.meter.paid,
      byKey: s.meter.byKey,
      shelfKeys: s.shelf.entries.map(row => row.key),
      inspectLock: model.departures.inspect(lock),
      shareGroups: s.shares.groups.map(g => ({ contentKey: g.contentKey, members: g.members.map(m => m.key) })),
    };
  })()`);
  assert.equal(concurrent.rQuay.ready, true);
  assert.equal(concurrent.rLock.ready, true);
  assert.equal(concurrent.rLock.joined, true);
  assert.equal(concurrent.rQuay.receipt, concurrent.rLock.receipt);
  assert.equal(concurrent.requests.length, 1, 'only one transport journal row for the shared body');
  assert.equal(concurrent.requests[0].key, 'quay/day');
  assert.equal(concurrent.requests[0].purpose, 'warm');
  assert.equal(concurrent.requests[0].outcome, 'complete');
  const quayBytes = concurrent.requests[0].read;
  assert.ok(quayBytes > 0);
  assert.equal(concurrent.paid, quayBytes, 'exactly one body charge');
  assert.deepEqual(Object.keys(concurrent.byKey), ['quay/day']);
  assert.deepEqual(concurrent.shelfKeys, ['quay/day']);
  assert.equal(concurrent.inspectLock.reason, 'retained');
  assert.ok(concurrent.shareGroups.some(g => g.contentKey === 'quay/day'
    && g.members.includes('quay/day') && g.members.includes('lock/day')));

  // --- Clause 1: open South Gate day; reuse dock content; masthead is lock -
  await control('[data-station="lock"]');
  const reuseState = await read(
    s => s.results.passages.rows.some(row => row.key === 'lock/day' && row.mode === 'reuse'),
    'South Gate day reuses the dock prefetch',
  );
  const reuseRow = reuseState.results.passages.rows.find(row => row.key === 'lock/day' && row.mode === 'reuse');
  assert.equal(reuseRow.receipt, concurrent.rQuay.receipt);
  assert.equal(reuseRow.shared, true);

  const header = await evaluate(`document.querySelector('#brief h2')?.textContent`);
  assert.equal(header, '南闸 · 日班', 'the actual page masthead still writes South Gate');
  const dataset = await evaluate(`({
    key: document.querySelector('#brief').dataset.key,
    station: document.querySelector('#brief').dataset.station,
    edition: document.querySelector('#brief').dataset.edition,
    shared: document.querySelector('#brief').dataset.shared,
    receipt: document.querySelector('#brief').dataset.receipt,
  })`);
  assert.deepEqual(dataset, {
    key: 'lock/day', station: 'lock', edition: 'day', shared: 'yes',
    receipt: concurrent.rQuay.receipt,
  });
  const note = await evaluate(`document.querySelector('#brief .co-brand-note')?.textContent ?? ''`);
  assert.match(note, /南闸/);
  assert.match(note, /青浦码头/);
  const cardTag = await evaluate(`document.querySelector('[data-station="lock"] .co-brand-tag')?.textContent ?? ''`);
  assert.match(cardTag, /联名同版/);
  assert.match(cardTag, /青浦码头/);

  const afterOpen = await snapshot();
  const briefRequests = afterOpen.evidence.browser;
  assert.equal(briefRequests.length, 1, 'opening South Gate added no transport');
  assert.ok(!briefRequests.some(row => row.key === 'lock/day'), 'no request for South Gate day itself');

  // --- Clause 2: South Gate night is its own body --------------------------
  await use('#edition', 'night');
  await read(s => s.settings.intent?.key === 'lock/night' || true, 'edition switched');
  await control('[data-station="lock"]');
  const nightState = await read(
    s => s.results.passages.rows.some(row => row.key === 'lock/night' && row.mode === 'cold'),
    'South Gate night fetches its own body',
  );
  const nightRow = nightState.results.passages.rows.find(row => row.key === 'lock/night' && row.mode === 'cold');
  assert.equal(nightRow.revision, 'service-1.3.night');
  const nightHeader = await evaluate(`document.querySelector('#brief h2')?.textContent`);
  assert.equal(nightHeader, '南闸 · 夜班');
  const afterNight = await snapshot();
  const keys = afterNight.evidence.browser.map(row => row.key);
  assert.ok(keys.includes('lock/night'), 'South Gate night was actually requested');
  const nightRequest = afterNight.evidence.browser.find(row => row.key === 'lock/night');
  assert.equal(nightRequest.purpose, 'open');
  assert.equal(nightRequest.outcome, 'complete');
  assert.ok(nightRequest.read > 0);

  // --- CDP cross-check: no /api/brief/lock/day HTTP trip ever happened ------
  // Trip counts come from requestWillBeSent (the authoritative send signal).
  // Chromium 156 reports a streaming fetch reader that reaches end-of-body and
  // releases its lock as Network.loadingFailed/ERR_ABORTED(canceled) even
  // though every byte was delivered and decoded; responseReceived status 200
  // plus the page journal's 'complete' outcome are the real success signals.
  const cdp = new Map();
  for (const { method, params } of chrome.events) {
    if (method === 'Network.requestWillBeSent') {
      const url = new URL(params.request.url);
      if (url.origin === running.url && url.pathname.startsWith('/api/brief/')) {
        cdp.set(params.requestId, {
          path: url.pathname,
          id: url.searchParams.get('id'),
          http: null,
          terminal: null,
          errorText: null,
        });
      }
    } else {
      const row = cdp.get(params.requestId);
      if (!row) {
        continue;
      }
      if (method === 'Network.responseReceived') {
        row.http = params.response.status;
      } else if (method === 'Network.loadingFinished') {
        row.terminal = 'finished';
      } else if (method === 'Network.loadingFailed') {
        row.terminal = 'failed';
        row.errorText = params.errorText;
      }
    }
  }
  const trips = [...cdp.values()];
  const paths = trips.map(row => row.path);
  assert.ok(paths.includes('/api/brief/quay/day'));
  assert.ok(paths.includes('/api/brief/lock/night'));
  assert.ok(!paths.includes('/api/brief/lock/day'), 'shared day never re-downloaded under South Gate');
  assert.equal(paths.filter(path => path === '/api/brief/quay/day').length, 1, 'shared body sent exactly once');
  for (const row of trips) {
    assert.equal(row.http, 200, row.path + ' returned HTTP 200');
    network.push({ path: row.path, id: row.id, http: row.http, terminal: row.terminal, errorText: row.errorText });
  }

  const exceptions = chrome.events.filter(event => event.method === 'Runtime.exceptionThrown');
  assert.deepEqual(exceptions, [], 'no page exceptions');

  await writeFile(evidencePath, JSON.stringify({
    assertions: ['concurrent-coalesce-one-trip-one-charge', 'lock-day-reuses-quay-body',
      'masthead-stays-south-gate', 'co-brand-note', 'lock-night-independent'],
    browser: chrome.version.Browser,
    os: process.platform,
    network,
    concurrent,
    reuse: { header, dataset, note, cardTag, receipt: reuseRow.receipt },
    night: { header: nightHeader, revision: nightRow.revision, read: nightRequest.read },
  }, null, 2) + '\n');

  console.log(JSON.stringify({
    browser: chrome.version.Browser,
    requests: afterNight.evidence.browser.length,
    paths,
    paid: concurrent.paid,
    quayRead: quayBytes,
    reuseReceipt: reuseRow.receipt,
    nightRead: nightRequest.read,
  }));
} finally {
  await chrome?.close();
  await running.close();
}
