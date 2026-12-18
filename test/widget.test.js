'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const api = require('../lib/widget-route');
const TrafficError = require('../lib/errors');
const { duration } = require('../widget-ui/widget');

function harness() {
  const calls = [];
  const device = {
    snapshot: {
      travelSeconds: 4200,
      trafficDelaySeconds: 600,
      distanceMeters: 58000,
      observedAt: Date.now(),
      arrivalAt: '2026-11-17T12:00:00Z',
      origin: 'Home',
      destination: 'Work',
      incidentComplete: true,
      incidentIdentityComplete: true,
      detailsStatus: 'fresh',
      incidents: [{ category: 'roadworks', severity: 'minor', description: 'Roadworks' }],
      geometryRevision: 'current',
      geometry: [[[1, 2]]],
    },
    getName: () => 'Commute',
    distanceUnit: () => 'km',
    getSetting: () => true,
    fresh: () => true,
    mapEnabled: true,
    routeImage: { revision: 'current', buffer: Buffer.from('png') },
    refresh: async (background) => {
      calls.push(background);
    },
  };
  const homey = {
    app: { language: () => 'en', distanceUnit: () => 'km' },
    settings: { get: () => null },
    clock: { getTimezone: () => 'Europe/Prague' },
    drivers: {
      getDriver: (id) => {
        assert.equal(id, 'route');
        return {
          getDeviceById: (uuid) => {
            // Deliberately different from pairing data.id.
            if (uuid !== 'homey-uuid') throw new Error('Not found');
            return device;
          },
        };
      },
    },
  };
  return {
    device, calls, homey, params: { id: 'homey-uuid' },
  };
}

test('widget GET reads the chosen Homey device cache without refreshing or exposing geometry', async () => {
  const h = harness();
  const data = await api.getRoute(h);
  assert.equal(data.name, 'Commute');
  assert.equal(data.status, 'fresh');
  assert.equal(data.withoutDelaySeconds, 3600);
  assert.equal(data.incidentCount, 1);
  assert.equal(data.map.revision, 'current');
  assert.equal(data.geometry, undefined);
  assert.equal(data.apiKey, undefined);
  assert.deepEqual(h.calls, []);
  await assert.rejects(api.getRoute({ ...h, params: { id: 'pairing-id' } }), /ROUTE_DEVICE_NOT_FOUND/);
  h.device.deleted = true;
  await assert.rejects(api.getRoute(h), /ROUTE_DEVICE_NOT_FOUND/);
});

test('widget distinguishes waiting, partial, stale and genuine zero values', async () => {
  const h = harness();
  h.device.snapshot.trafficDelaySeconds = 0;
  h.device.snapshot.incidents = [];
  let data = await api.getRoute(h);
  assert.equal(data.delaySeconds, 0);
  assert.equal(data.incidentCount, 0);
  assert.equal(data.status, 'fresh');
  h.device.snapshot.trafficDelaySeconds = null;
  h.device.snapshot.incidentComplete = false;
  data = await api.getRoute(h);
  assert.equal(data.delaySeconds, null);
  assert.equal(data.withoutDelaySeconds, null);
  assert.equal(data.incidentCount, null);
  assert.equal(data.status, 'partial');
  h.device.fresh = () => false;
  data = await api.getRoute(h);
  assert.equal(data.status, 'stale');
  assert.equal(data.arrivalAt, null);
  assert.equal(data.travelSeconds, 4200);
  h.device.snapshot = null;
  data = await api.getRoute(h);
  assert.equal(data.status, 'waiting');
  assert.equal(data.travelSeconds, null);
  assert.equal(data.map.revision, null);
});

test('widget bounds incident details and marks incomplete details explicitly', async () => {
  const h = harness();
  h.device.snapshot.incidents = Array.from({ length: 10 }, () => ({
    category: 'unknown', severity: 'unknown', description: 'x'.repeat(500),
  }));
  const data = await api.getRoute(h);
  assert.equal(data.incidentCount, 10);
  assert.equal(data.incidents.length, 3);
  assert.equal(data.incidents[0].description.length, 240);
  assert.equal(data.incidentDetailsPartial, true);
  assert.equal(data.status, 'partial');
});

test('map endpoint serves only the matching current buffer and never starts generation', async () => {
  const h = harness();
  h.query = { revision: 'current' };
  assert.equal((await api.getMap(h)).image, 'data:image/png;base64,cG5n');
  assert.equal((await api.getMap({ ...h, query: { revision: 'old' } })).image, null);
  h.device.snapshot.geometryRevision = 'new';
  assert.equal((await api.getMap(h)).image, null);
  h.device.snapshot.geometryRevision = 'current';
  h.device.mapEnabled = false;
  assert.equal((await api.getMap(h)).image, null);
  h.device.mapEnabled = true;
  h.device.routeImage.buffer = Buffer.alloc(2 * 1024 * 1024 + 1);
  assert.equal((await api.getMap(h)).image, null);
  assert.deepEqual(h.calls, []);
});

test('widget follows the camera frame revision when only traffic changes', async () => {
  const h = harness();
  h.device.snapshot.mapRevision = 'updated-traffic';
  h.query = { revision: 'current' };
  assert.equal((await api.getRoute(h)).map.revision, null);
  assert.equal((await api.getMap(h)).image, null);
  h.device.routeImage.revision = 'updated-traffic';
  assert.equal((await api.getRoute(h)).map.revision, 'updated-traffic');
  assert.equal((await api.getMap(h)).image, null);
  h.query.revision = 'updated-traffic';
  assert.ok((await api.getMap(h)).image);
});

test('manual refresh delegates to existing foreground refresh and sanitizes failures', async () => {
  const h = harness();
  assert.equal((await api.refreshRoute(h)).status, 'fresh');
  assert.deepEqual(h.calls, [false]);
  h.device.refresh = async () => {
    throw new TrafficError('DAILY_QUOTA_EXCEEDED');
  };
  await assert.rejects(api.refreshRoute(h), /DAILY_QUOTA_EXCEEDED/);
  h.device.refresh = async () => {
    throw new Error('https://example.invalid/?key=secret');
  };
  await assert.rejects(api.refreshRoute(h), /^TrafficError: ROUTE_REFRESH_FAILED$/);
});

test('duration switches to hours at 60 minutes and preserves unavailable values', () => {
  for (const [seconds, expected] of [[null, '—'], [NaN, '—'], [-1, '—'], [0, '0 min'], [30, '<1 min'], [60, '1 min'], [3599, '59 min'], [3600, '1 h'], [3660, '1 h 1 min'], [90000, '25 h']]) {
    assert.equal(duration(seconds), expected);
  }
});

test('widget bundles match their source and select one app route device', () => {
  const root = path.resolve(__dirname, '..');
  for (const layout of ['overview', 'status']) {
    const base = path.join(root, 'widgets', `route-${layout}`);
    const manifest = JSON.parse(fs.readFileSync(path.join(base, 'widget.compose.json')));
    assert.deepEqual(manifest.devices, { type: 'app', singular: true, filter: { capabilities: 'measure_travel_time' } });
    assert.equal(manifest.api.refreshRoute.method, 'POST');
    for (const name of ['index.html', 'widget.css', 'widget.js']) {
      assert.equal(fs.readFileSync(path.join(base, 'public', name), 'utf8'), fs.readFileSync(path.join(root, 'widget-ui', name), 'utf8').replace('__LAYOUT__', layout));
    }
  }
});
