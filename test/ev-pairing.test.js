'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const vm = require('node:vm');
const { Locations } = require('../lib/locations');
const { EvProfiles } = require('../lib/ev-state');
const { tags } = require('../lib/language');
const manifest = require('../app.json');

const filename = resolve(__dirname, '../drivers/ev_journey/driver.js');
const nativeRequire = createRequire(filename);
const mod = { exports: {} };
vm.runInThisContext(`(function(require,module){${readFileSync(filename, 'utf8')}\n})`, { filename })(
  (name) => (name === 'homey' ? { Driver: class {} } : nativeRequire(name)), mod,
);
const Driver = mod.exports;

const current = {
  name: 'Custom EV',
  capacityKwh: 60,
  currentSoc: 65,
  targetSoc: 18,
  stopSoc: 10,
  maxDcKw: 125,
  consumptionCurve: [[40, 16], [100, 20]],
  chargingCurve: [[0, 100], [100, 12]],
  connectors: [{ currentType: 'DC', plugTypes: ['Combo_to_IEC_62196_Type_2_Base'] }],
};

function pairingSession(device, language = 'cs') {
  const settings = new Map([['saved_locations', [{
    id: 'work', label: 'Work', latitude: 51, longitude: 15,
  }]]]);
  const geocoded = [];
  const calculations = [];
  const changes = [];
  const homey = {
    settings,
    manifest,
    geolocation: { getLatitude: () => 49, getLongitude: () => 14 },
  };
  homey.app = {
    evAccount: 'account',
    language: () => language,
    distanceUnit: () => 'km',
    locations: new Locations({
      async geocode(input) {
        geocoded.push(input);
        return { data: { results: [{ title: 'Confirmed address', type: 'address', position: { type: 'Point', coordinates: [16, 50] } }] } };
      },
    }, homey),
    evProfiles: new EvProfiles(settings, (id) => changes.push(id)),
    async evCalculate(config, profile) {
      calculations.push({ config, profile });
      return { _map: { geometry: [] }, calculation_status: 'charging_planned', stops: [{ name: 'Test stop' }] };
    },
  };
  const handlers = new Map();
  const session = { setHandler: (name, handler) => handlers.set(name, handler) };
  const driver = new Driver();
  driver.homey = homey;
  driver.configure(session, device);
  const emit = (name, arg) => handlers.get(name)(arg);
  return {
    emit, geocoded, calculations, profiles: homey.app.evProfiles, changes,
  };
}

test('EV pairing uses confirmed locations, persistent profiles and explicit test calculations', async () => {
  const {
    emit, geocoded, calculations, profiles,
  } = pairingSession();
  const screen = await emit('initialize');
  assert.equal(screen.language, 'cs');
  assert.equal(screen.text.journey, 'Cesta elektromobilem');
  assert.deepEqual(screen.locations, [{ id: 'work', label: 'Work' }]);
  assert.equal(screen.repair, false);
  const profile = await emit('save_profile', { draft: current });
  assert.equal(profiles.get(profile.id).currentSoc, 65);
  const options = {
    profileId: profile.id,
    weatherMode: 'manual',
    weather: { correctionPercent: 8 },
    departAt: '2099-01-01T12:00:00.000Z',
  };
  const config = { name: 'Home to work', selections: { origin: 0, destination: 0, waypoints: [{ endpoint: 'waypoint1', index: 0 }] }, options };
  await assert.rejects(emit('save', config), { code: 'CONFIRM_LOCATIONS' });
  await emit('search', { endpoint: 'origin', input: 'home' });
  await emit('search', { endpoint: 'waypoint1', input: 'saved:work' });
  await emit('search', { endpoint: 'destination', input: 'Street' });
  assert.deepEqual(geocoded, ['Street']);

  const paired = await emit('save', config);
  assert.match(paired.data.id, /^[\da-f-]{36}$/);
  assert.deepEqual(paired, await emit('save', config));
  assert.equal(paired.store.ev_config.waypoints[0].label, 'Work');
  assert.equal(paired.store.ev_config.destination.label, 'Confirmed address');
  assert.equal(paired.store.ev_config.weather.validFrom, options.departAt);
  assert.equal(paired.store.ev_config.weather.validUntil, '2099-01-01T15:00:00.000Z');
  assert.equal(calculations.length, 0);
  await assert.rejects(emit('save', { ...config, options: { ...options, departAt: '2001-01-01T00:00:00Z' } }), { code: 'INVALID_EV_DEPARTURE' });
  assert.deepEqual(await emit('test', config), { calculation_status: 'charging_planned', stops: [{ name: 'Test stop' }] });
  assert.equal(calculations.length, 1);
  assert.deepEqual(calculations[0].config, paired.store.ev_config);
});

test('EV repair shows cached stops and keeps shared current SoC and newer Flow weather', async () => {
  let config = {
    profileId: 'car',
    origin: { latitude: 49, longitude: 14, label: 'Home' },
    destination: { latitude: 51, longitude: 15, label: 'Work' },
    weatherMode: 'external',
  };
  const result = { stops: [{ name: 'East station' }, { name: 'West station' }] };
  const device = {
    getName: () => 'Home to work',
    distanceUnit: () => 'km',
    getStoreValue: (key) => (key === 'ev_config' ? config : { account: 'account', result }),
    fresh: () => false,
    replaceConfig: async (next) => {
      config = next;
    },
  };
  const { emit, profiles, changes } = pairingSession(device);
  const original = profiles.save({ id: 'car', ...current });
  const screen = await emit('initialize');
  assert.equal(screen.repair, true);
  assert.deepEqual(screen.lastResult, { result, fresh: false });
  const later = profiles.save({ ...original, currentSoc: 48 }, { external: true });
  const edited = await emit('save_profile', { draft: { ...original, manufacturer: 'Maker' } });
  assert.equal(edited.currentSoc, 48);
  assert.equal(edited.socSource, 'external');
  assert.equal(edited.socUpdatedAt, later.socUpdatedAt);
  assert.equal(edited.manufacturer, 'Maker');
  assert.deepEqual(changes, ['car', 'car', 'car']);

  const weather = { temperatureC: 14, validFrom: '2030-01-01T12:00:00.000Z', validUntil: '2030-01-01T15:00:00.000Z' };
  config = { ...config, weather };
  const repair = await emit('save', {
    options: { profileId: 'car', strategy: 'manualFastest', weatherMode: 'external' },
    selections: { origin: 0, destination: 0, waypoints: [] },
  });
  assert.deepEqual(repair, { repaired: true });
  assert.deepEqual(config.weather, weather);
  assert.equal(config.strategy, 'manualFastest');
});

test('EV pair and repair views match and static labels resolve in each catalog', async () => {
  const folder = resolve(__dirname, '../drivers/ev_journey');
  const pairing = readFileSync(resolve(folder, 'pair/configure.html'), 'utf8');
  assert.equal(pairing, readFileSync(resolve(folder, 'repair/configure.html'), 'utf8'));
  const keys = [...pairing.matchAll(/data-ev="(\w+)"/g)].map(([, key]) => key);
  for (const language of Object.keys(tags)) {
    // eslint-disable-next-line no-await-in-loop
    const { text } = await pairingSession(undefined, language).emit('initialize');
    for (const key of keys) assert.ok(text[key], `${language}.${key}`);
  }
});
