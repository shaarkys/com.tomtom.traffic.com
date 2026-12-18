'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PNG } = require('pngjs');
const api = require('../widgets/ev-journey/api');
const { duration } = require('../widgets/ev-journey/public/widget');
const { catalog, tags } = require('../lib/language');
const TrafficError = require('../lib/errors');
const manifest = require('../widgets/ev-journey/widget.compose.json');

function harness() {
  const calls = [];
  const calculatedAt = '2026-11-25T13:12:00.000Z';
  const capabilities = new Map([['ev_current_soc', 57.5], ['ev_soc_status', 'manual']]);
  const device = {
    status: 'charging_planned',
    mapEnabled: true,
    getName: () => 'EV commute',
    distanceUnit: () => 'km',
    getCapabilityValue: (id) => capabilities.get(id),
    fresh: () => true,
    calculate: async () => {
      calls.push('calculate');
    },
    config: { origin: 'Private address', profileId: 'private-profile' },
    snapshot: {
      account: 'account',
      key: 'private-cache-key',
      result: {
        calculated_at: calculatedAt,
        calculation_status: 'charging_planned',
        current_soc_percent: 56,
        required_departure_soc_percent: 138.6,
        arrival_soc_percent: 0,
        charging_stops_count: 1,
        total_time_minutes: 160.4,
        distance_km: 259,
        stops: [{ name: 'Private station' }],
      },
    },
    evMapSnapshot: { mapRevision: 'charge-starts', geometry: [[[20, 30]]] },
    routeImage: { revision: 'charge-starts', buffer: Buffer.from([137, 80, 78, 71]) },
  };
  const homey = {
    app: { language: () => 'en', distanceUnit: () => 'km', evAccount: 'account' },
    settings: { get: () => null },
    clock: { getTimezone: () => 'Europe/Prague' },
    drivers: {
      getDriver(id) {
        assert.equal(id, 'ev_journey');
        return {
          getDeviceById: (uuid) => {
            if (uuid !== 'homey-uuid') throw new Error('Private lookup error');
            return device;
          },
        };
      },
    },
  };
  return {
    device, capabilities, homey, params: { id: 'homey-uuid' }, query: { revision: 'charge-starts' }, calls, calculatedAt,
  };
}

test('EV widget reads only display values for a selected Homey EV Journey', async () => {
  const h = harness();
  const data = await api.getJourney(h);
  assert.deepEqual(data, {
    name: 'EV commute',
    language: 'en',
    timeZone: 'Europe/Prague',
    status: 'charging_planned',
    fresh: true,
    calculatedAt: Date.parse(h.calculatedAt),
    currentSoc: 57.5,
    socStale: false,
    requiredDepartureSoc: 138.6,
    arrivalSoc: 0,
    chargingStops: 1,
    journeyMinutes: 160.4,
    distanceKm: 259,
    distanceUnit: 'km',
    map: { state: 'ready', revision: 'charge-starts' },
  });
  assert.deepEqual(h.calls, []);
  await assert.rejects(api.getJourney({ ...h, params: { id: 'pairing-id' } }), /^TrafficError: EV_WIDGET_DEVICE_NOT_FOUND$/);
  h.device.stopped = true;
  await assert.rejects(api.getJourney(h), /EV_WIDGET_DEVICE_NOT_FOUND/);
});

test('EV widget distinguishes stale, error, pending and zero values with no false current result', async () => {
  const h = harness();
  h.device.snapshot.result.charging_stops_count = 0;
  assert.equal((await api.getJourney(h)).chargingStops, 0);
  h.device.fresh = () => false;
  h.capabilities.set('ev_soc_status', 'stale');
  const stale = await api.getJourney(h);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.fresh, false);
  assert.equal(stale.socStale, true);
  assert.equal(stale.currentSoc, 57.5);
  assert.equal(stale.requiredDepartureSoc, null);
  assert.equal(stale.arrivalSoc, null);
  assert.equal(stale.calculatedAt, Date.parse(h.calculatedAt));
  assert.deepEqual(stale.map, { state: 'waiting', revision: null });
  h.device.status = 'error';
  assert.equal((await api.getJourney(h)).status, 'error');
  h.device.status = 'pending';
  h.homey.app.evAccount = 'new-account';
  const pending = await api.getJourney(h);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.calculatedAt, null);
});

test('EV map GET returns the exact current camera bytes and rejects changed, pending and disabled frames', async () => {
  const h = harness();
  assert.deepEqual(await api.getMap(h), {
    revision: 'charge-starts', image: `data:image/png;base64,${h.device.routeImage.buffer.toString('base64')}`,
  });
  h.device.evMapSnapshot.mapRevision = 'new-charge-stops';
  assert.equal((await api.getMap(h)).image, null);
  h.device.routeImage.revision = 'new-charge-stops';
  assert.equal((await api.getMap(h)).image, null);
  h.query.revision = 'new-charge-stops';
  h.device.routeImage.pending = true;
  assert.equal((await api.getJourney(h)).map.state, 'loading');
  assert.equal((await api.getMap(h)).image, null);
  h.device.routeImage.pending = false;
  h.device.mapEnabled = false;
  assert.equal((await api.getJourney(h)).map.state, 'disabled');
  assert.equal((await api.getMap(h)).image, null);
  h.device.mapEnabled = true;
  h.device.fresh = () => false;
  assert.equal((await api.getMap(h)).image, null);
  h.device.fresh = () => true;
  h.device.routeImage.buffer = Buffer.alloc(2 * 1024 * 1024 + 1);
  assert.equal((await api.getMap(h)).image, null);
  h.device.evMapSnapshot = null;
  assert.equal((await api.getJourney(h)).map.state, 'waiting');
  h.device.routeImage.message = 'ROUTE MAP UNAVAILABLE';
  assert.equal((await api.getJourney(h)).map.state, 'unavailable');
  assert.deepEqual(h.calls, []);
});

test('EV widget POST runs the existing calculation and only exposes safe error codes', async () => {
  const h = harness();
  assert.equal((await api.refreshJourney(h)).fresh, true);
  assert.deepEqual(h.calls, ['calculate']);
  h.device.calculate = async () => {
    throw new TrafficError('EV_SOC_STALE');
  };
  await assert.rejects(api.refreshJourney(h), /^TrafficError: EV_SOC_STALE$/);
  h.device.calculate = async () => {
    throw new TrafficError('INVALID_API_KEY');
  };
  await assert.rejects(api.refreshJourney(h), /^TrafficError: EV_WIDGET_KEY$/);
  h.device.calculate = async () => {
    throw new Error('Private address and API key');
  };
  await assert.rejects(api.refreshJourney(h), /^TrafficError: EV_WIDGET_FAILED$/);
  h.device.calculate = async () => {
    h.device.stopped = true;
  };
  await assert.rejects(api.refreshJourney(h), /^TrafficError: EV_WIDGET_DEVICE_NOT_FOUND$/);
});

test('EV widget manifest, locales, previews and duration formatting cover its public UI', async () => {
  const h = harness();
  h.homey.app.language = () => 'cs';
  h.homey.settings.get = () => 'cs';
  assert.deepEqual((await api.getJourney(h)).words, catalog('cs').evWidget);
  assert.deepEqual(manifest.devices, { type: 'app', singular: true, filter: { capabilities: 'ev_planning_status' } });
  assert.equal(manifest.api.refreshJourney.method, 'POST');
  for (const code of Object.keys(tags)) {
    assert.equal(catalog(code).evWidget.title, manifest.name[code]);
    assert.deepEqual(Object.keys(catalog(code).evWidget.status), Object.keys(catalog('en').evWidget.status));
  }
  for (const mode of ['light', 'dark']) {
    const preview = PNG.sync.read(fs.readFileSync(path.join(__dirname, `../widgets/ev-journey/preview-${mode}.png`)));
    assert.equal(preview.width, 1024);
    assert.equal(preview.height, 1024);
    assert.equal(preview.data[3], 0);
  }
  assert.equal(duration(null, 'en'), '—');
  assert.equal(duration(60, 'en'), '1 hr');
  assert.equal(duration(62, 'en'), '1 hr 2 min');
});
