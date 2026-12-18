'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const { resolve } = require('node:path');
const { PNG } = require('pngjs');
const { WIDTH, HEIGHT } = require('../lib/map-renderer');
const EvCalculations = require('../lib/ev-cache');
const { EvProfiles, SOC_MAX_AGE } = require('../lib/ev-state');
const TrafficError = require('../lib/errors');

const filename = resolve(__dirname, '../drivers/ev_journey/device.js');
const nativeRequire = createRequire(filename);
const mod = { exports: {} };
vm.runInThisContext(`(function(require,module){${readFileSync(filename, 'utf8')}\n})`, { filename })(
  (name) => (name === 'homey' ? { Device: class {} } : nativeRequire(name)), mod,
);
const Device = mod.exports;
const fixture = {
  id: 'car',
  name: 'Test EV',
  capacityKwh: 74,
  currentSoc: 70,
  targetSoc: 15,
  maxDcKw: 99,
  stopSoc: 10,
  consumptionCurve: [[40, 14], [90, 19]],
  chargingCurve: [[0, 90], [100, 8]],
  connectors: [{ currentType: 'DC', plugTypes: ['Combo_to_IEC_62196_Type_2_Base'] }],
};
const config = {
  profileId: 'car',
  origin: { latitude: 50, longitude: 14 },
  destination: { latitude: 51, longitude: 15 },
  targetSoc: 12,
  strategy: 'automaticFastest',
  departAt: 'now',
  weatherMode: 'none',
};

function harness(calculate, clock = Date.now) {
  const settings = new Map();
  const pendingTimers = new Set();
  const app = {
    evDevices: new Set(), evAccount: 'first-account', language: () => 'en', distanceUnit: () => 'km',
  };
  app.evProfiles = new EvProfiles(settings, (id) => {
    for (const device of app.evDevices) if (device.config.profileId === id) device.inputsChanged();
  }, clock);
  app.evProfiles.save(fixture);
  const service = new EvCalculations({ calculate }, clock);
  app.evCalculate = (journey, profile) => service.calculate(journey, profile);
  const newDevice = (store = new Map([['ev_config', structuredClone(config)]]), values = new Map()) => {
    const device = new Device();
    return Object.assign(device, {
      homey: {
        app,
        __: (id) => id,
        images: { createImage: async () => ({ setStream() {}, update: async () => {}, unregister: async () => {} }) },
        flow: { getDeviceTriggerCard: () => ({ trigger: async () => {}, getArgumentValues: async () => [] }) },
        setTimeout: (fn) => {
          pendingTimers.add(fn); return fn;
        },
        clearTimeout: (fn) => pendingTimers.delete(fn),
      },
      registerCapabilityListener() {},
      setCameraImage: async () => {},
      getSetting: () => undefined,
      getStoreValue: (id) => store.get(id),
      setStoreValue: async (id, value) => store.set(id, value),
      unsetStoreValue: async (id) => store.delete(id),
      getCapabilityValue: (id) => values.get(id),
      hasCapability: (id) => values.has(id),
      addCapability: async (id) => values.set(id, null),
      setCapabilityValue: async (id, value) => values.set(id, value),
      setWarning: async () => {},
      unsetWarning: async () => {},
      error() {},
      log() {},
    });
  };
  return { app, newDevice, pendingTimers };
}

const sample = (profile, extra = {}) => ({
  calculation_status: 'feasible',
  current_soc_percent: profile.currentSoc,
  journey_feasible: true,
  without_charging: true,
  charging_required: false,
  arrival_soc_percent: 30,
  distance_km: 100,
  energy_consumption_kwh: 20,
  weather_status: 'none',
  cacheSeconds: 60,
  ...extra,
});

test('EV camera renders the selected map without persisting it and clears it after a shared profile edit', async () => {
  const map = {
    geometry: [[[14, 50], [14.5, 50.5]], [[14.5, 50.5], [15, 51]]],
    geometryRevision: 'path',
    mapRevision: 'charger',
    chargingLegs: [0],
  };
  const { app, newDevice } = harness(async (journey, profile) => sample(profile, { _map: map }));
  let mapRequests = 0;
  const png = new PNG({ width: WIDTH, height: HEIGHT });
  png.data.fill(255);
  app.client = {
    mapCopyright: async () => '©TomTom',
    staticMap: async () => {
      mapRequests += 1;
      return { bytes: PNG.sync.write(png), cache: '' };
    },
  };
  const device = newDevice();
  let cameraId;
  device.setCameraImage = async (id) => {
    cameraId = id;
  };
  await device.onInit();
  assert.equal(cameraId, 'route_map');
  assert.equal(mapRequests, 0);
  await device.onSettings({ newSettings: { route_map_enabled: false }, changedKeys: ['route_map_enabled'] });
  assert.equal('_map' in await device.calculate(), false);
  assert.equal(mapRequests, 0);
  assert.equal('_map' in device.getStoreValue('ev_result').result, false);
  await device.onSettings({ newSettings: { route_map_enabled: true }, changedKeys: ['route_map_enabled'] });
  await device.routeImage.pending;
  assert.ok(device.routeImage.buffer);
  assert.equal(device.routeImage.revision, map.mapRevision);
  await device.calculate();
  assert.equal(mapRequests, 1);
  await device.setSoc(50);
  assert.equal(device.evMapSnapshot, null);
  assert.equal(device.routeImage.buffer, null);
  assert.equal(mapRequests, 1);
  await device.onUninit();
});

test('paired journeys share in-flight work and directive-limited cache, while a different journey runs independently', async () => {
  let calls = 0;
  const gate = Promise.withResolvers();
  const { newDevice } = harness(async (journey, profile) => {
    calls += 1; await gate.promise; return sample(profile, { target_arrival_soc_percent: journey.targetSoc });
  });
  const a = newDevice(); const b = newDevice(); const c = newDevice();
  await Promise.all([a.onInit(), b.onInit(), c.onInit()]);
  await c.updateConfig({ targetSoc: 18 });
  assert.equal(calls, 0);
  const results = Promise.all([a.calculate(), b.calculate(), c.calculate(), a.calculate()]);
  await new Promise((done) => {
    setImmediate(done);
  });
  assert.equal(calls, 2);
  gate.resolve();
  const [first, second, third] = await results;
  assert.equal(first.calculated_at, second.calculated_at);
  assert.equal(third.target_arrival_soc_percent, 18);
  await a.calculate();
  assert.equal(calls, 2);
  assert.equal(a.getCapabilityValue('ev_consumption_kwh_100km'), 20);
});

test('repair during a pending calculation suppresses superseded results', async () => {
  const gate = Promise.withResolvers();
  const { newDevice } = harness(async (journey, profile) => {
    await gate.promise; return sample(profile);
  });
  const device = newDevice(); await device.onInit();
  const pending = device.calculate();
  await new Promise((done) => {
    setImmediate(done);
  });
  await device.updateConfig({ targetSoc: 20 });
  gate.resolve();
  await assert.rejects(pending, /EV_INPUT_CHANGED/);
  assert.equal(device.getStoreValue('ev_result'), undefined);
  assert.equal(device.fresh(), false);
});

test('shared SoC changes affect only journeys using that vehicle and never request routing', async () => {
  let calls = 0;
  const { newDevice, app } = harness(async (journey, profile) => {
    calls += 1; return sample(profile);
  });
  app.evProfiles.save({ ...fixture, id: 'second' });
  const a = newDevice(); const b = newDevice(); const c = newDevice();
  await Promise.all([a.onInit(), b.onInit(), c.onInit()]);
  await c.updateConfig({ profileId: 'second' });
  await Promise.all([a.calculate(), b.calculate(), c.calculate()]);
  await a.setSoc(0);
  await b.writes;
  assert.equal(b.getCapabilityValue('ev_current_soc'), 0);
  assert.equal(b.getCapabilityValue('ev_soc_status'), 'external');
  assert.equal(b.getCapabilityValue('ev_distance_km'), null);
  assert.equal(b.fresh(), false);
  assert.equal(b.lastResult().current_soc_percent, 70);
  assert.equal(c.fresh(), true);
  assert.equal(calls, 2);
});

test('restart restores observations locally, stale external SoC blocks routing, and credential rotation invalidates old results', async () => {
  let calls = 0;
  let now = Date.now();
  const { newDevice, app } = harness(async (journey, profile) => {
    calls += 1; return sample(profile);
  }, () => now);
  const store = new Map([['ev_config', config]]); const values = new Map();
  const a = newDevice(store, values); await a.onInit(); await a.calculate(); await a.onUninit();
  const b = newDevice(store, values); await b.onInit();
  assert.equal(b.fresh(), true);
  app.evAccount = 'replacement';
  await b.inputsChanged();
  assert.throws(() => b.lastResult(), /EV_RESULT_MISSING/);
  now -= SOC_MAX_AGE + 1000;
  await b.setSoc(60);
  assert.equal(b.getCapabilityValue('ev_soc_status'), 'stale');
  await assert.rejects(b.calculate(), /EV_SOC_STALE/);
  assert.equal(calls, 1);
  await b.onDeleted();
  assert.equal(app.evDevices.size, 0);
});

test('cache obeys no-store, weather validity boundaries and explicit departure time', async () => {
  let calls = 0; let now = Date.now();
  const service = new EvCalculations({
    calculate: async (journey, profile) => {
      calls += 1; return sample(profile, { cacheSeconds: calls > 1 ? 60 : 0 });
    },
  }, () => now);
  const journey = { ...config, weatherMode: 'manual', weather: { validUntil: new Date(now + 1000).toISOString() } };
  await service.calculate(journey, fixture);
  await service.calculate(journey, fixture);
  await service.calculate(journey, fixture);
  assert.equal(calls, 2);
  now += 1000;
  await service.calculate(journey, fixture);
  assert.equal(calls, 3);
  assert.throws(() => service.calculate({ ...journey, departAt: new Date(now - 1).toISOString() }, fixture), /INVALID_EV_DEPARTURE/);
});

test('failed refresh reports an error, keeps historical result and can recover on demand', async () => {
  let fail = false;
  const { newDevice } = harness(async (journey, profile) => {
    if (fail) throw new TrafficError('QUOTA_LIMIT');
    return sample(profile, { cacheSeconds: 0 });
  });
  const device = newDevice(); await device.onInit(); await device.calculate();
  fail = true;
  await assert.rejects(device.calculate(), /QUOTA_LIMIT/);
  assert.equal(device.lastResult().data_fresh, false);
  assert.equal(device.getCapabilityValue('ev_planning_status'), 'error');
  fail = false;
  await device.calculate();
  assert.equal(device.fresh(), true);
});

test('EV journey in miles adds its miles capability once and keeps km values and tokens', async () => {
  const { app, newDevice } = harness(async (journey, profile) => sample(profile));
  const device = newDevice();
  let setting = 'mi';
  device.getSetting = (key) => (key === 'distance_unit' ? setting : undefined);
  app.distanceUnit = (value) => (value === 'mi' ? 'mi' : 'km');
  const added = [];
  const addCapability = device.addCapability.bind(device);
  device.addCapability = async (id) => {
    added.push(id); await addCapability(id);
  };
  await device.onInit();
  const result = await device.calculate();
  assert.deepEqual(added, ['ev_distance_mi']);
  assert.equal(device.getCapabilityValue('ev_distance_km'), 100);
  assert.ok(Math.abs(device.getCapabilityValue('ev_distance_mi') - 62.137119) < 1e-6);
  assert.equal(result.distance_km, 100);
  assert.equal('distance_mi' in device.getStoreValue('ev_result').result, false);
  setting = 'km';
  await device.onSettings({ newSettings: { distance_unit: 'km' }, changedKeys: ['distance_unit'] });
  await device.onUninit();
  await device.onInit();
  assert.deepEqual(added, ['ev_distance_mi']);
  assert.equal(device.hasCapability('ev_distance_mi'), true);
  await device.onUninit();
});
