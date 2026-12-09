import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteMeter } from '../budget/meter.js';
import { BriefShelf } from '../budget/shelf.js';
import { Conditions } from '../intent/conditions.js';
import { Departures } from '../navigation/departures.js';
import { NavigationDesk } from '../navigation/open.js';
import { PassageSamples } from '../navigation/comparison.js';
import { ContentShareMap } from '../catalog/share.js';
import { decodeBrief } from '../catalog/brief.js';
import { loadSchedule } from '../origin/schedule.js';
import { startServer } from '../origin/server.js';
import { warmOwnership } from '../transfer/ownership.js';

// Selections shaped like the directory entries for the two co-branded
// stations. quay/day is the canonical dock issue; lock/day presents the same
// version under the South Gate masthead.
const jointRevision = 'service-1.2.day';
const quayDay = Object.freeze({
  key: 'quay/day', station: 'quay', edition: 'day',
  revision: jointRevision, bytes: 120, stops: 18, ttlMs: 10000,
  contentKey: 'quay/day',
});
const lockDay = Object.freeze({
  key: 'lock/day', station: 'lock', edition: 'day',
  revision: jointRevision, bytes: 120, stops: 18, ttlMs: 10000,
  contentKey: 'quay/day', contentStation: 'quay', coBrandLabel: '水岸联名',
});
const lockNight = Object.freeze({
  key: 'lock/night', station: 'lock', edition: 'night',
  revision: 'service-1.3.night', bytes: 150, stops: 38, ttlMs: 5000,
});
// South Gate later publishes its own independent day revision.
const lockDayUpdated = Object.freeze({ ...lockDay, revision: 'lock.independent.day.2' });

function recordingTransport(flights) {
  return {
    start(selection, purpose, profile, progress = () => {}) {
      const pending = Promise.withResolvers();
      const id = 'run.' + (flights.length + 1);
      const flight = {
        id,
        purpose,
        profile,
        selection,
        progress,
        done: pending.promise,
        cancel: () => pending.reject(new Error('closed')),
        complete(brief) {
          progress(selection.bytes);
          pending.resolve({ id, brief: brief ?? { ...selection } });
        },
        fail(error = new Error('transfer failed')) {
          pending.reject(error);
        },
      };
      flights.push(flight);
      return flight;
    },
  };
}

function fixture({ shares = null, capacity = 5 } = {}) {
  let time = 0;
  const now = () => ++time;
  const conditions = new Conditions();
  const meter = new ByteMeter(100000, 4);
  const shelf = new BriefShelf({ capacity, now });
  const flights = [];
  const events = [];
  const shown = [];
  const samples = new PassageSamples();
  const emit = (type, data) => events.push({ type, data });
  const transport = recordingTransport(flights);
  const departures = new Departures({ meter, shelf, conditions, transport, emit, shares });
  const desk = new NavigationDesk({
    shelf, transport, conditions, now, samples, emit, shares,
    publish: (brief, view) => shown.push({ brief, view }),
    paint: async () => {},
  });
  return { conditions, meter, shelf, flights, events, shown, samples, departures, desk, now };
}

test('dock day prefetch feeds the same-version South Gate open without another download, and the masthead stays South Gate', async () => {
  const f = fixture();
  const warm = f.departures.attempt(quayDay, { kind: 'dwell' });
  assert.equal(f.flights.length, 1);
  f.flights[0].complete();
  const warmResult = await warm;
  assert.equal(warmResult.ready, true);
  assert.equal(f.meter.snapshot().paid, 120);

  const open = await f.desk.open(lockDay);
  assert.equal(open.outcome, 'visible');
  assert.equal(open.sample.mode, 'reuse');
  assert.equal(open.sample.key, 'lock/day');
  assert.equal(open.sample.shared, true);
  assert.equal(open.sample.receipt, f.flights[0].id);

  // The South Gate open started no transport and spent no second allowance.
  assert.equal(f.flights.length, 1);
  assert.equal(f.meter.snapshot().paid, 120);
  assert.equal(f.meter.snapshot().active, 0);

  const published = f.shown.at(-1);
  assert.equal(published.view.key, 'lock/day');
  assert.equal(published.view.station, 'lock');
  assert.equal(published.view.edition, 'day');
  assert.equal(published.view.contentStation, 'quay');
  assert.equal(published.view.shared, true);
  assert.equal(published.view.receipt, f.flights[0].id);
  // The bytes presented are exactly the ones fetched at the dock.
  assert.equal(published.brief.key, 'quay/day');

  const rows = f.samples.snapshot().rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, 'lock/day');
  assert.equal(rows[0].revision, jointRevision);
  assert.equal(rows[0].receipt, 'run.1');

  // The South Gate card now sees the shared completed piece as retained.
  assert.equal(f.departures.inspect(lockDay).reason, 'retained');
});

test('two co-branded stations concurrently qualifying for prefetch share one trip and one quota charge', async () => {
  const f = fixture();
  const quayAttempt = f.departures.attempt(quayDay, { kind: 'dwell', sources: ['pointer'] });
  const lockAttempt = f.departures.attempt(lockDay, { kind: 'dwell', sources: ['focus'] });

  assert.equal(f.flights.length, 1);
  assert.equal(f.flights[0].selection.key, 'quay/day');
  assert.equal(f.events.filter(event => event.type === 'warm-start').length, 1);
  assert.equal(f.events.filter(event => event.type === 'warm-joined').length, 1);
  const joined = f.events.find(event => event.type === 'warm-joined');
  assert.equal(joined.data.key, 'lock/day');
  assert.equal(joined.data.receipt, f.flights[0].id);

  f.flights[0].complete();
  const [quayResult, lockResult] = await Promise.all([quayAttempt, lockAttempt]);
  assert.equal(quayResult.ready, true);
  assert.equal(lockResult.ready, true);
  assert.equal(lockResult.joined, true);
  assert.equal(quayResult.receipt, 'run.1');
  assert.equal(lockResult.receipt, 'run.1');

  assert.equal(f.flights.length, 1);
  const meter = f.meter.snapshot();
  assert.equal(meter.paid, 120);
  assert.equal(meter.active, 0);
  assert.deepEqual(Object.keys(meter.byKey), ['quay/day']);
  assert.equal(meter.byKey['quay/day'], 120);

  // The shared content is retained once under the canonical dock key.
  assert.equal(f.shelf.has(quayDay), true);
  assert.equal(f.shelf.has({ key: 'quay/day', revision: lockDay.revision }), true);
  assert.equal(f.departures.inspect(lockDay).allowed, false);
  assert.equal(f.departures.inspect(lockDay).reason, 'retained');
});

test('South Gate night reads its own body and cannot use the dock day receipt', async () => {
  const f = fixture();
  const warm = f.departures.attempt(quayDay);
  f.flights[0].complete();
  await warm;

  const openPromise = f.desk.open(lockNight);
  assert.equal(f.flights.length, 2);
  const nightFlight = f.flights[1];
  assert.equal(nightFlight.purpose, 'open');
  assert.equal(nightFlight.selection.key, 'lock/night');
  assert.equal(nightFlight.selection.revision, 'service-1.3.night');
  nightFlight.complete();
  const open = await openPromise;

  assert.equal(open.outcome, 'visible');
  assert.equal(open.sample.mode, 'cold');
  assert.equal(open.sample.key, 'lock/night');
  assert.equal(open.sample.revision, 'service-1.3.night');
  assert.equal(open.sample.receipt, 'run.2');
  assert.equal(f.shown.at(-1).view.station, 'lock');
  assert.equal(f.shown.at(-1).view.edition, 'night');
  // The dock day charge is the only meter settlement; the night body is a
  // separate actual request.
  assert.equal(f.meter.snapshot().paid, 120);
});

test('a later independent South Gate revision really requests its own body and rejects the stale dock issue', async () => {
  const f = fixture();
  const warm = f.departures.attempt(quayDay);
  f.flights[0].complete();
  await warm;
  assert.equal(f.shelf.snapshot().entries.length, 1);

  const openPromise = f.desk.open(lockDayUpdated);
  assert.equal(f.flights.length, 2);
  const updateFlight = f.flights[1];
  assert.equal(updateFlight.purpose, 'open');
  assert.equal(updateFlight.selection.key, 'lock/day');
  assert.equal(updateFlight.selection.revision, 'lock.independent.day.2');
  updateFlight.complete();
  const open = await openPromise;

  assert.equal(open.outcome, 'visible');
  assert.equal(open.sample.mode, 'cold');
  assert.equal(open.sample.key, 'lock/day');
  assert.equal(open.sample.revision, 'lock.independent.day.2');
  assert.equal(open.sample.receipt, 'run.2');
  assert.equal(f.shown.at(-1).view.receipt, 'run.2');

  // The stale dock revision was evicted by the mismatch lookup, never presented.
  assert.equal(f.shelf.has(quayDay), false);
  assert.equal(f.shelf.snapshot().entries.length, 0);
});

test('a failed shared trip fails both joiners once and a retry starts a fresh trip', async () => {
  const f = fixture();
  const quayAttempt = f.departures.attempt(quayDay);
  const lockAttempt = f.departures.attempt(lockDay);
  assert.equal(f.flights.length, 1);
  f.flights[0].fail();
  const [quayResult, lockResult] = await Promise.all([quayAttempt, lockAttempt]);
  assert.equal(quayResult.ready, false);
  assert.equal(lockResult.ready, false);
  assert.equal(f.meter.snapshot().paid, 0);

  const retry = f.departures.attempt(quayDay);
  assert.equal(f.flights.length, 2);
  f.flights[1].complete();
  assert.equal((await retry).ready, true);
  assert.equal(f.meter.snapshot().paid, 120);
});

test('ContentShareMap resolves the canonical source and drives share-aware ownership credit', () => {
  const map = new ContentShareMap([quayDay, lockDay, lockNight]);
  assert.equal(map.contentKeyOf(lockDay), 'quay/day');
  assert.equal(map.sourceOf(lockDay).key, 'quay/day');
  assert.equal(map.sourceOf(quayDay).key, 'quay/day');
  assert.equal(map.sameContent(
    { key: 'quay/day', revision: jointRevision },
    { key: 'lock/day', revision: jointRevision },
  ), true);
  assert.equal(map.sameContent(
    { key: 'quay/day', revision: jointRevision },
    { key: 'lock/day', revision: 'lock.independent.day.2' },
  ), false);

  const requests = [{
    id: 'run.1', purpose: 'warm', key: 'quay/day', revision: jointRevision,
    profile: 'local', end: 10, outcome: 'complete', read: 120,
  }];
  const passages = {
    rows: [{ mode: 'reuse', key: 'lock/day', revision: jointRevision, receipt: 'run.1', bytes: 120, token: 2 }],
    dropped: 0,
  };
  const report = warmOwnership(requests, { entries: [] }, passages, { paid: 120 },
    (a, b) => map.sameContent(a, b));
  assert.equal(report.rows[0].state, 'used');
  assert.equal(report.rows[0].uses, 1);
  assert.equal(report.totals.used, 120);
  assert.equal(report.totals.avoided, 120);

  // Without the share predicate the same cross-station receipt is not credited.
  const strict = warmOwnership(requests, { entries: [] }, passages, { paid: 120 });
  assert.equal(strict.rows[0].state, 'unused');
  assert.equal(strict.totals.unused, 120);
});

test('the live schedule and origin serve one shared day body for the co-branded pair and independent night', async () => {
  const { manifest, documents, directory } = await loadSchedule();
  const quay = directory.select('quay', 'day');
  const lock = directory.select('lock', 'day');
  const lockNight = directory.select('lock', 'night');

  assert.equal(lock.contentKey, 'quay/day');
  assert.equal(lock.contentStation, 'quay');
  assert.equal(lock.revision, quay.revision);
  assert.equal(lock.bytes, quay.bytes);
  assert.equal(lock.stops, quay.stops);
  assert.equal(lock.ttlMs, quay.ttlMs);
  assert.equal(lockNight.contentKey, undefined);
  assert.equal(lockNight.revision, 'service-1.3.night');
  assert.equal(documents.get('lock/day').body, documents.get('quay/day').body);
  assert.equal(documents.get('lock/day').revision, quay.revision);
  assert.notEqual(documents.get('lock/night').revision, quay.revision);
  assert.equal(manifest.find(station => station.id === 'lock').editions.day.coBrandLabel, '水岸联名');

  const decoded = decodeBrief(documents.get('lock/day').body, lock);
  assert.equal(decoded.key, 'lock/day');
  assert.equal(decoded.station, 'lock');
  assert.equal(decoded.contentStation, 'quay');
  assert.equal(decoded.revision, quay.revision);
  assert.equal(decoded.calls.length, lock.stops);
  assert.throws(
    () => decodeBrief(documents.get('lock/day').body, { ...lock, contentStation: undefined }),
    /different station/,
  );

  const shares = ContentShareMap.fromDirectory(directory);
  assert.equal(shares.sourceOf(lock).key, 'quay/day');
  const group = shares.snapshot().groups.find(row => row.contentKey === 'quay/day');
  assert.deepEqual(group.members.map(member => member.key).sort(), ['lock/day', 'quay/day']);

  const server = await startServer();
  try {
    const directoryJson = await fetch(server.url + '/api/directory').then(response => response.json());
    const quayIssue = directoryJson.stations.find(station => station.id === 'quay').editions.day;
    const lockIssue = directoryJson.stations.find(station => station.id === 'lock').editions.day;
    assert.equal(lockIssue.revision, quayIssue.revision);
    assert.equal(lockIssue.contentKey, 'quay/day');

    const quayUrl = server.url + '/api/brief/quay/day?id=cobrandq.1&purpose=warm&profile=local';
    const lockUrl = server.url + '/api/brief/lock/day?id=cobrandq.2&purpose=warm&profile=local';
    const nightUrl = server.url + '/api/brief/lock/night?id=cobrandq.3&purpose=warm&profile=local';
    const [quayResponse, lockResponse, nightResponse] = await Promise.all([
      fetch(quayUrl), fetch(lockUrl), fetch(nightUrl),
    ]);
    assert.equal(quayResponse.status, 200);
    assert.equal(lockResponse.status, 200);
    assert.equal(nightResponse.status, 200);
    assert.equal(quayResponse.headers.get('x-warmroute-revision'), quayIssue.revision);
    assert.equal(lockResponse.headers.get('x-warmroute-revision'), lockIssue.revision);
    assert.notEqual(nightResponse.headers.get('x-warmroute-revision'), quayIssue.revision);

    const quayBytes = Buffer.from(await quayResponse.arrayBuffer());
    const lockBytes = Buffer.from(await lockResponse.arrayBuffer());
    assert.ok(quayBytes.equals(lockBytes), 'both co-branded URLs return the identical shared body');
    assert.equal(quayBytes.length, quayIssue.bytes);
    assert.equal(lockBytes.length, lockIssue.bytes);

    const receipts = await fetch(server.url + '/api/receipts?run=cobrandq').then(response => response.json());
    assert.equal(receipts.rows.length, 3);
    const byKey = new Map(receipts.rows.map(row => [row.key, row]));
    assert.equal(byKey.get('quay/day').outcome, 'finished');
    assert.equal(byKey.get('lock/day').outcome, 'finished');
    assert.equal(byKey.get('lock/day').written, lockBytes.length);
    assert.equal(byKey.get('lock/night').key, 'lock/night');
  } finally {
    await server.close();
  }
});

test('the wired share map lets the real directory selections coalesce and reuse', async () => {
  const { directory } = await loadSchedule();
  const shares = ContentShareMap.fromDirectory(directory);
  let time = 0;
  const now = () => ++time;
  const meter = new ByteMeter(200000, 4);
  const shelf = new BriefShelf({ capacity: 5, now });
  const flights = [];
  const transport = recordingTransport(flights);
  const conditions = new Conditions();
  const departures = new Departures({ meter, shelf, conditions, transport, emit: () => {}, shares });
  const desk = new NavigationDesk({
    shelf, transport, conditions, now, samples: new PassageSamples(),
    emit: () => {}, publish: () => {}, paint: async () => {}, shares,
  });

  const quay = directory.select('quay', 'day');
  const lock = directory.select('lock', 'day');
  const warm = departures.attempt(quay);
  assert.equal(flights.length, 1);
  assert.equal(flights[0].selection.key, 'quay/day');
  flights[0].complete();
  await warm;

  const open = await desk.open(lock);
  assert.equal(open.outcome, 'visible');
  assert.equal(open.sample.mode, 'reuse');
  assert.equal(open.sample.key, 'lock/day');
  assert.equal(open.sample.shared, true);
  assert.equal(open.sample.receipt, flights[0].id);
  assert.equal(flights.length, 1);
  assert.equal(meter.snapshot().paid, quay.bytes);
});

test('a diverged South Gate revision prefetches its own issue through the share registry', async () => {
  // The registry still indexes lock/day under the shared content key, but its
  // revision has moved past the dock's joint issue. The coordinator must
  // fetch lock's own revision under lock's key, not redirect to quay.
  const shares = new ContentShareMap([quayDay, lockDayUpdated]);
  const f = fixture({ shares });

  const attempt = f.departures.attempt(lockDayUpdated, { kind: 'manual' });
  assert.equal(f.flights.length, 1);
  assert.equal(f.flights[0].selection.key, 'lock/day');
  assert.equal(f.flights[0].selection.revision, 'lock.independent.day.2');
  f.flights[0].complete();
  const result = await attempt;

  assert.equal(result.ready, true);
  assert.equal(result.shared, false);
  const meter = f.meter.snapshot();
  assert.equal(meter.paid, lockDayUpdated.bytes);
  assert.deepEqual(Object.keys(meter.byKey), ['lock/day']);
  assert.deepEqual(f.shelf.snapshot().entries.map(row => row.key), ['lock/day']);
  assert.equal(
    f.flights.some(flight => flight.selection.key === 'quay/day'),
    false,
    'the stale dock issue is never fetched for a diverged lock revision',
  );

  // A concurrent second caller for the same diverged lock issue still joins
  // the single lock trip rather than starting another.
  const lockAgain = Object.freeze({ ...lockDayUpdated });
  const second = f.departures.attempt(lockAgain, { kind: 'dwell' });
  // The first flight already settled and retained; the second sees retained.
  const secondResult = await second;
  assert.equal(secondResult.allowed, false);
  assert.equal(secondResult.reason, 'retained');
  assert.equal(f.flights.length, 1);
});
