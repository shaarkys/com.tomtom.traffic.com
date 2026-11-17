'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RequestManager } = require('../lib/request-manager');
const TomTomClient = require('../lib/tomtom-client');
const TrafficError = require('../lib/errors');
const { Locations, parseCoordinates, coordinates } = require('../lib/locations');
const { Routes, normalize } = require('../lib/routes');
const IncidentEvents = require('../lib/events');
const Thresholds = require('../lib/thresholds');
const { active, validate } = require('../lib/schedule');
const { routeTokens, incidentTokens, summary } = require('../lib/summary');

const settings = (initial) => {
  const values = structuredClone(initial || {});
  return {
    get: (key) => values[key],
    set: (key, value) => {
      values[key] = structuredClone(value);
    },
  };
};
const fixture = (traffic) => ({
  routes: [{
    summary: {
      travelDurationInSeconds: 1925, trafficDelayDurationInSeconds: 485, lengthInMeters: 16123, arrivalDateTime: '2026-11-16T08:00:00Z',
    },
    sections: traffic === undefined ? {} : { traffic },
    legs: [{ path: { coordinates: [[16, 49], [17, 50]] } }],
  }],
});
const section = (id = 'event-1', severity = 'minor') => ({ eventId: id, iconCategory: 'roadWorks', delayMagnitude: severity });
const point = coordinates(49, 16, 'Test');

test('coordinates retain human ordering and reject malformed numeric inputs', () => {
  assert.deepEqual(parseCoordinates('49.2,16.6'), { latitude: 49.2, longitude: 16.6, label: '49.2,16.6' });
  for (const invalid of ['91,0', '0,181', '49,16,2', 'NaN,16']) assert.throws(() => parseCoordinates(invalid));
  assert.equal(parseCoordinates('Brno'), null);
  assert.throws(() => coordinates(null, null));
});

test('unattended ambiguous locations fail; exact address and confirmed labels resolve', async () => {
  const homey = {
    settings: settings({
      saved_locations: [{
        id: 'saved-1', label: 'Office', latitude: 49, longitude: 16,
      }],
    }),
    geolocation: { getLatitude: () => 49, getLongitude: () => 16 },
  };
  const client = { geocode: async () => ({ data: { results: [{ type: 'address', title: '1 Test Road, Brno', position: { type: 'Point', coordinates: [16, 49] } }] } }) };
  const locations = new Locations(client, homey);
  assert.equal((await locations.resolve('Office')).latitude, 49);
  assert.equal((await locations.resolve('1 Test Road, Brno')).longitude, 16);
  await assert.rejects(locations.resolve('Test Road'), /AMBIGUOUS/);
  await assert.rejects(locations.resolve('saved:missing'), /MISSING/);
  await assert.rejects(locations.resolve(''), /INVALID/);
});

test('requested optional traffic sections can be omitted for valid empty routes', () => {
  const unknown = normalize(fixture());
  assert.equal(unknown.incidentComplete, true);
  const known = normalize(fixture([]));
  assert.equal(known.incidentComplete, true);
  known.origin = 'A'; known.destination = 'B';
  assert.equal(routeTokens(known).travel_time_minutes, 1925 / 60);
  assert.equal(incidentTokens(known).incident_count, 0);
  assert.equal(incidentTokens(unknown).incident_count, 0);
  assert.throws(() => incidentTokens({ ...unknown, incidentComplete: false }), /INCOMPLETE/);
  const missing = fixture([]); delete missing.routes[0].summary.trafficDelayDurationInSeconds;
  assert.equal(normalize(missing).trafficDelaySeconds, null);
  assert.throws(() => routeTokens(normalize(missing)), /INCOMPLETE/);
});

test('duplicate event sections collapse; unknown severity is not major', () => {
  const parsed = normalize(fixture([section(), section(), section('event-2', 'undefined')]));
  assert.equal(parsed.incidents.length, 2);
  assert.equal(parsed.incidents[1].severity, 'unknown');
  const tokens = incidentTokens(parsed);
  assert.equal(tokens.incident_count, 2);
  assert.equal(tokens.unknown_severity_count, 1);
  assert.equal(tokens.data_status, 'partial');
  assert.equal(tokens.classification_complete, false);
});

test('missing incident identity stays partial and cannot advance disappearance detection', () => {
  const events = new IncidentEvents(); events.observe(normalize(fixture([section()]), 0));
  const anonymous = normalize(fixture([{ iconCategory: 'roadWorks', delayMagnitude: 'minor' }]), 900000);
  assert.equal(incidentTokens(anonymous).data_status, 'partial');
  assert.equal(anonymous.incidentIdentityComplete, false);
  assert.deepEqual(events.observe(anonymous), []);
});

test('compatible concurrent calls share transport but isolate consumer labels and mutations', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const routes = new Routes({
    route: async () => {
      calls += 1; await gate; return { data: fixture([]), cacheSeconds: 60 };
    },
  });
  const first = routes.calculate(point, point);
  const second = routes.calculate({ ...point, label: 'Other' }, point);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(b.origin, 'Other');
  a.incidents.push({ id: 'mutation' });
  assert.equal(b.incidents.length, 0);
  assert.equal((await routes.calculate(point, point)).isCached, true);
  await routes.calculate(point, { ...point, longitude: 17 });
  assert.equal(calls, 2);
});

test('no-cache responses are not reused and details failure preserves routing', async () => {
  let calls = 0;
  const routes = new Routes({
    route: async () => {
      calls += 1; return { data: fixture([section()]), cacheSeconds: 0 };
    },
    incidents: async () => {
      throw new TrafficError('HTTP_503');
    },
  });
  const a = await routes.calculate(point, point, [], { details: true });
  assert.equal(a.travelSeconds, 1925);
  assert.equal(a.detailsStatus, 'unavailable');
  await routes.calculate(point, point, [], { details: true });
  assert.equal(calls, 2);
});

test('budget reserves attempts before network and survives manager replacement', async () => {
  const store = settings({ request_caps: { routing: 2 } });
  const manager = new RequestManager({ settings: store, spacing: 0 });
  let calls = 0;
  await manager.request('routing', async () => {
    calls += 1; assert.ok(store.get('request_ledger')); return true;
  });
  manager.close();
  const next = new RequestManager({ settings: store, spacing: 0 });
  await next.request('routing', async () => {
    calls += 1;
  });
  await assert.rejects(next.request('routing', async () => {
    calls += 1;
  }), /QUOTA/);
  assert.equal(calls, 2); next.close();
});

test('background reserve and corrupt ledger fail closed', async () => {
  const manager = new RequestManager({ settings: settings({ request_caps: { routing: 1 } }), spacing: 0 });
  await assert.rejects(manager.request('routing', async () => true, { background: true }), /QUOTA/);
  assert.equal(await manager.request('routing', async () => true), true); manager.close();
  const corrupt = new RequestManager({ settings: settings({ request_ledger: { version: 8 } }) });
  await assert.rejects(corrupt.request('routing', async () => true), /LEDGER/); corrupt.close();
});

test('transient errors retry once and charge both attempts', async () => {
  const store = settings(); const manager = new RequestManager({ settings: store, spacing: 0 });
  let calls = 0;
  await assert.rejects(manager.request('routing', async () => {
    calls += 1; throw new TrafficError('HTTP_503', 503);
  }), /503/);
  assert.equal(calls, 2);
  assert.equal(Object.values(store.get('request_ledger').days)[0].routing, 2); manager.close();
});

test('429 uses full Retry-After, does not retry, and exposes no provider body', async () => {
  const manager = new RequestManager({ settings: settings(), spacing: 0 });
  let calls = 0;
  const client = new TomTomClient(manager, () => 'synthetic-test-key', async (url, options) => {
    calls += 1;
    assert.ok(!url.includes('synthetic-test-key'));
    assert.equal(options.headers['TomTom-Api-Key'], 'synthetic-test-key');
    return new Response('sensitive provider error', { status: 429, headers: { 'Retry-After': '7200' } });
  });
  await assert.rejects(client.geocode('test'), (error) => error.code === 'RATE_OR_QUOTA_LIMIT' && error.retryAt > Date.now() + 7100000 && !error.message.includes('sensitive'));
  await assert.rejects(client.geocode('test'), /RATE_OR_QUOTA/);
  assert.equal(calls, 1); manager.close();
});

test('authentication failure stops later requests until client is replaced', async () => {
  const manager = new RequestManager({ settings: settings(), spacing: 0 }); let calls = 0;
  const client = new TomTomClient(manager, () => 'synthetic', async () => {
    calls += 1; return new Response('', { status: 401 });
  });
  await assert.rejects(client.geocode('test'), /INVALID_API_KEY/);
  await assert.rejects(client.geocode('test'), /INVALID_API_KEY/);
  assert.equal(calls, 1); manager.close();
});

test('client rejects malformed JSON, bounds payloads, and obeys cache-control', async () => {
  const manager = new RequestManager({ settings: settings(), spacing: 0 });
  const client = new TomTomClient(manager, () => 'synthetic', async () => new Response('not-json'));
  await assert.rejects(client.geocode('test'), /INVALID_JSON/);
  client.transport = async () => new Response('x'.repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(client.geocode('test'), /TOO_LARGE/);
  client.transport = async () => new Response('{}', { headers: { 'Cache-Control': 'no-cache, max-age=60' } });
  assert.equal((await client.geocode('test')).cacheSeconds, 0); manager.close();
});

test('threshold emits once, requires two rearm samples, and suppresses startup crossing', () => {
  const detector = new Thresholds(); const args = { metric: 'travel_time', direction: 'above', threshold: 35 };
  assert.equal(detector.observe(args, 40, 0), null);
  assert.equal(detector.observe(args, 34, 300000), null);
  assert.equal(detector.observe(args, 34, 600000), null);
  assert.ok(detector.observe(args, 36, 900000));
  assert.equal(detector.observe(args, 40, 1200000), null);
  assert.equal(detector.observe(args, 36, 1500000), null);
});

test('incidents baseline silently, failures never clear, detours are not clearance', () => {
  const events = new IncidentEvents();
  assert.deepEqual(events.observe(normalize(fixture([section()]), 0)), []);
  const next = normalize(fixture([section(), section('new')]), 300000);
  assert.equal(events.observe(next)[0].event, 'new');
  assert.deepEqual(events.observe(normalize(fixture(), 600000)), []);
  const detour = normalize(fixture([]), 900000); detour.geometryRevision = 'detour';
  assert.ok(events.observe(detour).every((e) => e.event === 'no_longer_relevant'));
  assert.deepEqual(events.observe(detour), []);
});

test('absence requires two complete observations spanning ten minutes', () => {
  const events = new IncidentEvents(); events.observe(normalize(fixture([section()]), 0));
  assert.deepEqual(events.observe(normalize(fixture([]), 300000)), []);
  assert.equal(events.observe(normalize(fixture([]), 600000))[0].event, 'no_longer_observed');
});

test('weekday overnight schedules belong to their starting day and use Prague time', () => {
  const schedule = {
    monitoring_enabled: true, routing_interval_minutes: 5, details_interval_minutes: 20, window_start: '23:00', window_end: '02:00', all_day: false, day_1: true,
  };
  validate(schedule);
  assert.equal(active(schedule, new Date('2026-11-16T23:30:00Z'), 'Europe/Prague'), true);
  assert.equal(active(schedule, new Date('2026-11-17T01:00:00Z'), 'Europe/Prague'), false);
  assert.throws(() => validate({ ...schedule, window_end: '25:00' }), /SCHEDULE/);
});

test('short Czech summaries and JSON outputs stay bounded', () => {
  const snapshot = normalize(fixture(Array.from({ length: 40 }, (_, i) => section(`id-${i}`, 'major'))));
  snapshot.destination = 'Brno'; snapshot.incidents.forEach((i) => {
    i.description = 'ž'.repeat(500);
  });
  assert.ok(Array.from(summary(snapshot, 'cs', 'short')).length <= 160);
  const tokens = incidentTokens(snapshot, 'cs');
  assert.equal(tokens.incident_count, 40);
  assert.equal(tokens.incidents_truncated, true);
  assert.ok(Buffer.byteLength(tokens.incidents_json) <= 8192);
  assert.equal(JSON.parse(tokens.incidents_json).total, 40);
});

test('queue close rejects queued callers and aborted transport returns safe timeout', async () => {
  const manager = new RequestManager({ settings: settings(), spacing: 0 });
  const first = manager.request('routing', (signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('private transport payload')));
  }));
  const queued = manager.request('routing', async () => true);
  const checks = [assert.rejects(first, /TIMEOUT/), assert.rejects(queued, /STOPPED/)];
  manager.close(); await Promise.all(checks);
});
