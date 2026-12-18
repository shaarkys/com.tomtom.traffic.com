'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const registerFlows = require('../lib/flow');
const { registerEvFlows } = require('../lib/ev-flow');
const { localSlot, forecast } = require('../lib/schedule');
const { incidentTokens } = require('../lib/summary');
const TrafficError = require('../lib/errors');
const { resolveDistanceUnit } = require('../lib/units');

const english = require('../locales/en.json');

const translate = (key, tokens = {}) => key.split('.').reduce((value, part) => value[part], english)
  .replace(/__(\w+)__/g, (_, token) => tokens[token]);
const root = path.resolve(__dirname, '..');
const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
const settings = Object.fromEntries(readJson('drivers/route/driver.settings.compose.json').map((s) => [s.id, s.value]));

const snapshot = () => ({
  observedAt: Date.now(),
  origin: 'A',
  destination: 'B',
  travelSeconds: 1925,
  trafficDelaySeconds: 485,
  distanceMeters: 16123,
  arrivalAt: '2026-11-17T00:00:00Z',
  incidents: [],
  incidentComplete: true,
  detailsStatus: 'disabled',
  geometryRevision: 'same',
});

function harness(calculate = async () => snapshot()) {
  const filename = path.join(root, 'drivers/route/device.js');
  const nativeRequire = createRequire(filename);
  const moduleStub = { exports: {} };
  const wrapper = vm.runInThisContext(`(function(require,module){${fs.readFileSync(filename, 'utf8')}\n})`, { filename });
  wrapper((name) => (name === 'homey' ? { Device: class {} } : nativeRequire(name)), moduleStub);
  const DeviceClass = moduleStub.exports;
  const device = new DeviceClass();
  const values = {};
  const store = { route_config: { origin: {}, destination: {} } };
  const events = [];
  const config = { ...settings };
  const listeners = {};
  Object.assign(device, {
    homey: {
      __: translate,
      app: {
        routeDevices: new Set(), language: () => 'en', distanceUnit: () => 'km', routes: { calculate }, checkSchedule: () => {},
      },
      flow: {
        getDeviceTriggerCard: (id) => ({
          trigger: async (d, tokens) => {
            events.push({ id, tokens });
          },
          getArgumentValues: async () => [],
        }),
      },
      clock: { getTimezone: () => 'Europe/Prague' },
      images: { createImage: async () => ({ setStream() {}, update: async () => {}, unregister: async () => {} }) },
    },
    hasCapability: () => true,
    registerCapabilityListener: (id, listener) => {
      listeners[id] = listener;
    },
    // Reproduce Homey's startup error when no per-device options are available.
    getCapabilityOptions: (id) => {
      throw new Error(`Invalid Capability: ${id}`);
    },
    addCapability: async () => {},
    setCapabilityOptions: async () => {},
    getSettings: () => config,
    getSetting: (key) => config[key],
    getName: () => 'Test',
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    getCapabilityValue: (key) => values[key],
    setCapabilityValue: async (key, value) => {
      values[key] = value;
    },
    setAvailable: async () => {},
    setCameraImage: async () => {},
    setWarning: async () => {},
    unsetWarning: async () => {},
    log: () => {},
    error: () => {},
  });
  return {
    device, values, events, config, listeners,
  };
}

test('device publishes meters and minutes, with no incident startup event', async () => {
  const { device, values, events } = harness();
  await device.onInit(); await device.refresh();
  assert.equal(values.measure_distance, 16123);
  assert.equal(values.measure_travel_time, 1925 / 60);
  assert.equal(events.filter((e) => e.id === 'route_updated').length, 1);
  assert.equal(events.filter((e) => e.id === 'route_incident_event').length, 0);
  await device.onDeleted(); assert.equal(device.homey.app.routeDevices.size, 0);
});

test('route replacement invalidates an in-flight response and clears old values', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { device, values, events } = harness(async () => {
    await gate; return snapshot();
  });
  await device.onInit();
  const refresh = device.refresh();
  const failure = assert.rejects(refresh, /ROUTE_CHANGED/);
  const repair = device.replaceRoute({ origin: { latitude: 50 }, destination: {} });
  await Promise.resolve(); release(); await Promise.all([failure, repair]);
  assert.equal(device.snapshot, null);
  assert.equal(values.measure_travel_time, null);
  assert.equal(events.filter((e) => e.id === 'route_updated').length, 0);
});

test('device deletion suppresses late results and triggers', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { device, events } = harness(async () => {
    await gate; return snapshot();
  });
  await device.onInit(); const refresh = device.refresh(); const check = assert.rejects(refresh, /ROUTE_CHANGED/);
  await device.onDeleted(); release(); await check;
  assert.equal(events.length, 0);
});

test('failed refresh keeps last-known values but conditions no longer consider them fresh', async () => {
  const { device, values } = harness(); await device.onInit(); await device.refresh();
  device.homey.app.routes.calculate = async () => {
    throw new Error('synthetic failure');
  };
  await assert.rejects(device.refresh());
  assert.equal(values.measure_distance, 16123);
  assert.equal(device.fresh(), false);
  assert.equal(values.traffic_data_status, 'stale');
});

test('all Flow registrations match Compose cards and dynamic results stay execution scoped', async () => {
  const cards = new Map();
  const get = (id) => {
    if (!cards.has(id)) {
      cards.set(id, {
        registerRunListener(listener) {
          this.listener = listener; return this;
        },
        registerArgumentAutocompleteListener() {},
      });
    }
    return cards.get(id);
  };
  const app = {
    homey: { __: translate, flow: { getDeviceTriggerCard: get, getConditionCard: get, getActionCard: get } },
    language: () => 'en',
    distanceUnit: () => 'km',
    locations: { resolve: async (input) => ({ label: input }), saved: () => [] },
    routes: { calculate: async (from, to) => ({ ...snapshot(), origin: from.label, destination: to.label }) },
  };
  registerFlows(app);
  registerEvFlows(app);
  for (const kind of ['actions', 'conditions', 'triggers']) {
    for (const filename of fs.readdirSync(path.join(root, '.homeycompose/flow', kind))) {
      const id = filename.replace('.json', '');
      const definition = readJson(`.homeycompose/flow/${kind}/${filename}`);
      if (kind !== 'triggers' || definition.args?.some((arg) => arg.name !== 'device')) assert.ok(cards.has(id), id);
    }
  }
  const args = {
    origin: 'A', destination: 'B', details: 'basic', style: 'short',
  };
  const [a, b] = await Promise.all([cards.get('calculate_route').listener(args), cards.get('calculate_route').listener({ ...args, destination: 'C' })]);
  assert.equal(a.destination, 'B'); assert.equal(b.destination, 'C');
  const declared = readJson('.homeycompose/flow/actions/calculate_route.json').tokens;
  for (const token of declared) assert.equal(typeof a[token.name], token.type);
  await assert.rejects(cards.get('route_value_compare').listener({
    device: { fresh: () => false }, metric: 'delay', operator: 'greater', minutes: 5,
  }), /NOT_FRESH/);
});

test('DST fallback shares a local slot, spring forward skips an hour', () => {
  assert.equal(localSlot(new Date('2026-10-25T00:30:00Z'), 'Europe/Prague', 5), localSlot(new Date('2026-10-25T01:30:00Z'), 'Europe/Prague', 5));
  assert.notEqual(localSlot(new Date('2026-03-29T00:30:00Z'), 'Europe/Prague', 5), localSlot(new Date('2026-03-29T01:30:00Z'), 'Europe/Prague', 5));
});

test('schedule forecast exposes expensive continuous incident polling', () => {
  const usage = forecast({
    ...settings, monitoring_enabled: true, all_day: true, details_enabled: true, details_interval_minutes: 5, day_6: true, day_7: true,
  });
  assert.ok(usage.incidents > 2500);
  assert.equal(forecast(settings).routing, 0);
});

test('Insights is enabled only for intended travel metrics; app identity is unchanged', () => {
  assert.equal(readJson('.homeycompose/app.json').id, 'com.tomtom.traffic.com');
  assert.equal(readJson('app.json').version, readJson('.homeycompose/app.json').version);
  assert.equal(readJson('.homeycompose/capabilities/measure_travel_time.json').insights, true);
  assert.equal(readJson('.homeycompose/capabilities/measure_traffic_delay.json').insights, true);
});

test('incident action succeeds first, second and later with optional unknown severity', async () => {
  let calls = 0;
  const incident = {
    id: 'work', category: 'roadworks', severity: 'unknown', relevance: 'confirmed_on_route', description: '',
  };
  const { device, config } = harness(async () => {
    calls += 1; return { ...snapshot(), incidents: [incident] };
  });
  Object.assign(config, {
    monitoring_enabled: true, routing_interval_minutes: 15, details_enabled: true, details_interval_minutes: 20, all_day: true,
  });
  await device.onInit();
  for (let i = 0; i < 3; i += 1) {
    const result = incidentTokens(await device.getIncidentSnapshot());
    assert.equal(result.incident_count, 1);
    assert.equal(result.data_status, 'partial');
    assert.equal(result.unknown_severity_count, 1);
  }
  assert.equal(calls, 1);
  device.snapshot.observedAt = Date.now() - 31 * 60000;
  await device.getIncidentSnapshot(); assert.equal(calls, 2);
});

test('reconstructed original failure: known incident succeeds then undefined severity remains usable', async () => {
  let severity = 'minor';
  const { device } = harness(async () => ({
    ...snapshot(),
    incidents: [{
      id: 'event', category: 'roadworks', severity, description: '',
    }],
  }));
  await device.onInit();
  assert.equal(incidentTokens(await device.getIncidentSnapshot()).data_status, 'fresh');
  severity = 'unknown'; await device.refresh();
  assert.equal(device.snapshot.incidents.some((i) => i.severity === 'unknown'), true); // Original rejection predicate.
  assert.equal(incidentTokens(await device.getIncidentSnapshot()).data_status, 'partial');
});

test('incident action joins active background refresh after cache expires', async () => {
  let release; let calls = 0;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { device } = harness(async () => {
    calls += 1; await gate; return snapshot();
  });
  await device.onInit();
  const background = device.refresh(true); const action = device.getIncidentSnapshot();
  release(); await Promise.all([background, action]); assert.equal(calls, 1);
});

test('unavailable and malformed incident data cannot become a successful empty result', async () => {
  const { device } = harness(async () => ({ ...snapshot(), incidentComplete: false }));
  await device.onInit();
  await assert.rejects(device.getIncidentSnapshot(), /INCOMPLETE_INCIDENT_RESULT/);
});

for (const code of ['TIMEOUT', 'RATE_OR_QUOTA_LIMIT', 'HTTP_503']) {
  test(`incident action reports ${code} and recovers on a later successful request`, async () => {
    let fail = true;
    const { device } = harness(async () => {
      if (fail) throw new TrafficError(code); return snapshot();
    });
    await device.onInit(); await assert.rejects(device.getIncidentSnapshot(), new RegExp(code));
    assert.equal(device.fresh('incidents'), false);
    fail = false;
    assert.equal(incidentTokens(await device.getIncidentSnapshot()).incident_count, 0);
  });
}

test('routing-only refresh retains still-fresh detail text at 15/20-minute cadence', async () => {
  let first = true;
  const incident = {
    id: 'same', category: 'roadworks', severity: 'minor', description: '',
  };
  const { device, config } = harness(async () => {
    const value = { ...snapshot(), incidents: [{ ...incident }] };
    if (first) {
      value.detailsStatus = 'fresh'; value.detailsObservedAt = Date.now(); value.incidents[0].description = 'Roadworks'; first = false;
    }
    return value;
  });
  config.details_enabled = true; config.routing_interval_minutes = 15; config.details_interval_minutes = 20;
  await device.onInit(); await device.refresh(); await device.refresh();
  assert.equal(device.snapshot.incidents[0].description, 'Roadworks');
  assert.equal(device.snapshot.detailsStatus, 'fresh');
});

test('restart rebuilds incident state on demand without duplicating baseline events', async () => {
  const { device, events } = harness(); await device.onInit(); await device.getIncidentSnapshot();
  await device.onUninit(); await device.onInit(); await device.getIncidentSnapshot();
  assert.equal(events.filter((e) => e.id === 'route_incident_event').length, 0);
});

test('distance migration adds kilometers without modifying legacy meter value or options', async () => {
  const { device, values } = harness();
  const capabilities = new Set(['measure_distance', 'measure_travel_time', 'measure_traffic_delay', 'measure_route_incidents']);
  const options = [];
  device.hasCapability = (id) => capabilities.has(id);
  device.addCapability = async (id) => {
    capabilities.add(id);
  };
  device.setCapabilityOptions = async (id) => {
    options.push(id);
  };
  values.measure_distance = 18542;
  await device.onInit(); assert.equal(values.measure_distance, 18542);
  await device.refresh();
  assert.equal(values.measure_distance, 16123);
  assert.equal(values.measure_distance_km, 16.123);
  assert.deepEqual(options, []);
  await device.onUninit(); await device.onInit(); await device.refresh();
  assert.equal(values.measure_distance_km, 16.123);
  assert.equal(capabilities.has('measure_distance'), true);
});

test('new route initializes without reading or overwriting capability options', async () => {
  const { device, values } = harness();
  device.addCapability = async () => assert.fail('New route already has its capabilities');
  device.setCapabilityOptions = async () => assert.fail('Preserve per-device options');
  const definition = readJson('.homeycompose/capabilities/measure_distance_km.json');
  assert.equal(definition.units.en, 'km');
  assert.equal(definition.decimals, 2);
  await device.onInit();
  assert.equal(device.homey.app.routeDevices.has(device), true);
  assert.equal(values.traffic_data_status, 'initializing');
  await device.refresh();
  assert.equal(values.measure_distance_km, 16.123);
});

test('route refresh button migrates once and shares concurrent manual refreshes', async () => {
  let release;
  let calls = 0;
  const { device, listeners, config } = harness(() => {
    calls += 1;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const caps = new Set(['measure_distance_km']);
  const added = [];
  device.hasCapability = (id) => caps.has(id);
  device.addCapability = async (id) => {
    caps.add(id); added.push(id);
  };
  await device.onInit();
  await device.onUninit();
  await device.onInit();
  assert.deepEqual(added, ['button.refresh']);
  assert.equal(config.monitoring_enabled, false);
  const first = listeners['button.refresh']();
  const second = listeners['button.refresh']();
  assert.equal(calls, 1);
  release(snapshot());
  await Promise.all([first, second]);
  assert.equal(device.fresh(), true);
  assert.equal(config.monitoring_enabled, false);
  await device.onDeleted();
  await assert.rejects(listeners['button.refresh'](), /STOPPED/);
});

test('route refresh button propagates quota failures to Homey', async () => {
  const { device, listeners } = harness(async () => {
    throw new TrafficError('QUOTA_LIMIT');
  });
  await device.onInit();
  await assert.rejects(listeners['button.refresh'](), /QUOTA_LIMIT/);
  assert.equal(device.failed, true);
});

test('map generation follows successful routes and disabling it preserves traffic data', async () => {
  const { device, config, values } = harness();
  await device.onInit();
  let updates = 0;
  device.routeImage.update = async () => {
    updates += 1; throw new Error('map failed');
  };
  await device.refresh();
  assert.equal(device.failed, false);
  assert.equal(updates, 1);
  assert.equal(values.measure_distance_km, 16.123);
  config.route_map_enabled = false;
  await device.onSettings({ newSettings: config, changedKeys: ['route_map_enabled'] });
  await device.refresh();
  assert.equal(updates, 1);
  assert.equal(device.routeImage.buffer, null);
  assert.equal(device.routeImage.message, 'ROUTE MAP DISABLED');
  await device.onUninit();
});

test('distance unit adds the miles capability once, rewrites the summary and never removes km', async () => {
  const { device, values, config } = harness();
  let appDefault = 'km';
  device.homey.app.distanceUnit = (setting) => resolveDistanceUnit({ device: setting, app: appDefault });
  const caps = new Set(['measure_distance_km', 'button.refresh', 'measure_distance']);
  const added = [];
  device.hasCapability = (id) => caps.has(id);
  device.addCapability = async (id) => {
    caps.add(id); added.push(id);
  };
  await device.onInit();
  await device.refresh();
  assert.deepEqual(added, []);
  assert.equal('measure_distance_mi' in values, false);
  assert.match(values.traffic_summary, /16\.12 km/);
  // Settings are not committed yet when onSettings runs.
  await device.onSettings({ newSettings: { ...config, distance_unit: 'mi' }, changedKeys: ['distance_unit'] });
  await device.distanceJob;
  await device.onSettings({ newSettings: { ...config, distance_unit: 'mi' }, changedKeys: ['distance_unit'] });
  await device.distanceJob;
  assert.deepEqual(added, ['measure_distance_mi']);
  assert.ok(Math.abs(values.measure_distance_mi - 16123 / 1609.344) < 1e-9);
  assert.match(values.traffic_summary, /10\.02 mi/);
  assert.equal(values.measure_distance_km, 16.123);
  await device.onSettings({ newSettings: { ...config, distance_unit: 'km' }, changedKeys: ['distance_unit'] });
  await device.distanceJob;
  assert.equal(caps.has('measure_distance_mi'), true);
  assert.match(values.traffic_summary, /16\.12 km/);
  // An inheriting device follows a later app-level change.
  config.distance_unit = 'inherit';
  appDefault = 'mi';
  await device.distanceUnitChanged();
  assert.match(values.traffic_summary, /10\.02 mi/);
  assert.deepEqual(added, ['measure_distance_mi']);
  await device.refresh();
  assert.ok(Math.abs(values.measure_distance_mi - 16123 / 1609.344) < 1e-9);
  await device.invalidate();
  assert.equal(values.measure_distance_mi, null);
  await device.onUninit();
});

test('a unit change during an in-flight route update ends with the new unit and skips replaced routes', async () => {
  let release;
  const { device, values, config } = harness(() => new Promise((resolve) => {
    release = resolve;
  }));
  device.homey.app.distanceUnit = (setting) => resolveDistanceUnit({ device: setting, app: 'km' });
  await device.onInit();
  const update = device.refresh();
  await device.onSettings({ newSettings: { ...config, distance_unit: 'mi' }, changedKeys: ['distance_unit'] });
  // Homey commits the settings after onSettings resolves, before the response arrives.
  config.distance_unit = 'mi';
  release(snapshot());
  await update;
  await device.distanceJob;
  assert.match(values.traffic_summary, /10\.02 mi/);
  // A route replaced while the change waits is never overwritten with stale values.
  const pending = device.refresh();
  await device.onSettings({ newSettings: { ...config, distance_unit: 'km' }, changedKeys: ['distance_unit'] });
  config.distance_unit = 'km';
  const invalidated = device.invalidate();
  release(snapshot());
  await pending.catch(() => {});
  await invalidated;
  await device.distanceJob;
  assert.equal(values.measure_distance_mi, null);
  assert.equal(values.traffic_summary, english.device.waiting);
  await device.onUninit();
});
