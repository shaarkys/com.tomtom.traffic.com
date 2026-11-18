'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { RequestManager, CAPS } = require('../lib/request-manager');

const english = require('../locales/en.json');

const translate = (key, tokens = {}) => key.split('.').reduce((value, part) => value[part], english)
  .replace(/__(\w+)__/g, (_, token) => tokens[token]);
const root = path.resolve(__dirname, '..');
const json = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const settings = (initial = {}) => ({
  values: initial,
  get(key) {
    return this.values[key];
  },
  set(key, value) {
    this.values[key] = value;
  },
});

function homeyClass(relative) {
  const filename = path.join(root, relative);
  const nativeRequire = createRequire(filename);
  const mod = { exports: {} };
  class HomeyBase {}
  vm.runInThisContext(`(function(require,module){${fs.readFileSync(filename, 'utf8')}\n})`, { filename })(
    (name) => (name === 'homey' ? { Device: HomeyBase, Driver: HomeyBase, App: HomeyBase } : nativeRequire(name)), mod,
  );
  return mod.exports;
}

function deviceHarness(requests) {
  const Device = homeyClass('drivers/tomtom/device.js');
  const device = new Device();
  const values = {};
  const listeners = {};
  const writes = [];
  const store = new Map();
  Object.assign(device, {
    homey: { __: translate, app: { requests, usageDevices: new Set() } },
    getStoreValue: (key) => store.get(key),
    setStoreValue: async (key, value) => store.set(key, value),
    hasCapability: () => true,
    addCapability: async () => {},
    setCapabilityOptions: async () => {},
    log: () => {},
    registerCapabilityListener: (id, fn) => {
      listeners[id] = fn;
    },
    getCapabilityValue: (id) => values[id],
    setCapabilityValue: async (id, value) => {
      values[id] = value; writes.push([id, value]);
    },
    setWarning: async (value) => {
      device.warning = value;
    },
    unsetWarning: async () => {
      device.warning = null;
    },
    error: () => {},
  });
  return {
    device, values, listeners, writes,
  };
}

test('usage snapshot follows reservation window, budgets and persistence without mutating the ledger', () => {
  let now = Date.parse('2026-11-17T12:00:00Z');
  const store = settings({
    request_caps: { routing: 10 },
    request_ledger: {
      version: 1,
      days: {
        '2026-10-16': { routing: 9 }, '2026-10-17': { routing: 2 }, '2026-11-17': { routing: 3, incidents: 1 },
      },
    },
  });
  const manager = new RequestManager({ settings: store, now: () => now });
  const saved = JSON.stringify(store.values);
  assert.deepEqual(manager.getUsage().products.routing, { used: 5, remaining: 5, limit: 10 });
  assert.equal(JSON.stringify(store.values), saved);
  manager.reserve('routing', false);
  assert.equal(manager.getUsage().products.routing.used, 6);
  assert.deepEqual(new RequestManager({ settings: store, now: () => now }).getUsage(), manager.getUsage());
  now += 86400000;
  assert.equal(manager.getUsage().products.routing.used, 4);
  store.set('request_caps', { routing: 2, incidents: 0 });
  const usage = manager.getUsage();
  assert.equal(usage.products.routing.remaining, 0);
  assert.equal(usage.products.incidents.remaining, 0);
  assert.equal(usage.total.remaining, CAPS.geocoding + CAPS.discover + CAPS.maps);
  assert.equal(usage.total.used, 5);
});

test('usage includes retries and rejects malformed accounting or budgets', async () => {
  const manager = new RequestManager({ settings: settings(), spacing: 0 });
  let attempts = 0;
  await manager.request('routing', async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('network');
  });
  assert.equal(manager.getUsage().products.routing.used, 2);
  const corrupt = new RequestManager({ settings: settings({ request_ledger: { invalid: true } }) });
  assert.throws(() => corrupt.getUsage(), /BUDGET_LEDGER_INVALID/);
  const invalid = new RequestManager({ settings: settings({ request_caps: { routing: -1 } }) });
  assert.throws(() => invalid.getUsage(), /INVALID_BUDGET/);
});

test('account pairing has stable identity and counter capabilities expose Insights', async () => {
  const Driver = homeyClass('drivers/tomtom/driver.js');
  const driver = new Driver();
  driver.homey = { __: translate };
  assert.deepEqual(await driver.onPairListDevices(), await driver.onPairListDevices());
  const manifest = json('drivers/tomtom/driver.compose.json');
  assert.equal(manifest.capabilities.length, 14);
  for (const base of ['measure_api_calls', 'measure_api_remaining']) {
    assert.equal(json(`.homeycompose/capabilities/${base}.json`).insights, true);
    for (const product of ['total', ...Object.keys(CAPS)]) assert.ok(manifest.capabilities.includes(`${base}.${product}`));
  }
  assert.ok(json('drivers/route/driver.compose.json').capabilities.includes('button.refresh'));
});

test('account refresh reads current local usage, avoids unchanged writes and cleans up', async () => {
  const store = settings();
  const requests = new RequestManager({ settings: store });
  const {
    device, values, listeners, writes,
  } = deviceHarness(requests);
  await device.onInit();
  assert.equal(values['measure_api_calls.total'], 0);
  assert.equal(values['measure_api_remaining.total'], Object.values(CAPS).reduce((a, b) => a + b));
  const count = writes.length;
  await listeners['button.refresh']();
  assert.equal(writes.length, count);
  requests.reserve('geocoding', false);
  store.set('request_caps', { geocoding: 7 });
  await device.refresh();
  assert.equal(values['measure_api_calls.geocoding'], 1);
  assert.equal(values['measure_api_remaining.geocoding'], 6);
  assert.match(values.api_usage_scope, /This app only/);
  await device.onDeleted();
  assert.equal(device.homey.app.usageDevices.size, 0);
  await assert.rejects(listeners['button.refresh'](), /STOPPED/);
});

test('invalid account ledger clears numbers instead of reporting full quota, then recovers', async () => {
  const { device, values } = deviceHarness(new RequestManager({ settings: settings() }));
  await device.onInit();
  device.homey.app.requests = new RequestManager({ settings: settings({ request_ledger: { bad: true } }) });
  await assert.rejects(device.refresh(), /BUDGET_LEDGER_INVALID/);
  assert.equal(values['measure_api_remaining.total'], null);
  assert.equal(values['measure_api_calls.routing'], null);
  assert.match(device.warning, /BUDGET_LEDGER_INVALID/);
  device.homey.app.requests = new RequestManager({ settings: settings() });
  await device.refresh();
  assert.equal(values['measure_api_calls.total'], 0);
  assert.equal(device.warning, null);
});

test('account deletion stops remaining writes in a pending refresh', async () => {
  const { device, values } = deviceHarness(new RequestManager({ settings: settings() }));
  await device.onInit();
  device.homey.app.requests.reserve('routing', false);
  let release;
  device.setCapabilityValue = async (id, value) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    values[id] = value;
  };
  const update = device.refresh();
  const stop = device.onDeleted();
  release();
  await Promise.all([update, stop]);
  assert.equal(values['measure_api_calls.routing'], 0);
  assert.equal(device.homey.app.usageDevices.size, 0);
});

test('app scheduler refreshes usage even if a route tick fails and stops on shutdown', async () => {
  const App = homeyClass('app.js');
  const app = new App();
  const timers = [];
  let refreshes = 0;
  app.homey = {
    setTimeout: (fn, delay) => {
      timers.push({ fn, delay });
    },
  };
  app.error = () => {};
  app.routeDevices = new Set([{
    tick: async () => {
      throw new Error('route failure');
    },
  }]);
  app.usageDevices = new Set([{
    refresh: async () => {
      refreshes += 1;
    },
  }]);
  app.scheduleTick();
  assert.equal(timers[0].delay, 30000);
  timers[0].fn();
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(refreshes, 1);
  assert.equal(timers.length, 2);
  app.stopped = true;
  timers[1].fn();
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(timers.length, 2);
});

test('existing account devices gain map counters once without resetting the ledger', async () => {
  const requests = new RequestManager({ settings: settings() });
  requests.reserve('maps', false);
  const { device, values } = deviceHarness(requests);
  const caps = new Set();
  let additions = 0;
  device.hasCapability = (id) => caps.has(id);
  device.addCapability = async (id) => {
    additions += 1; caps.add(id);
  };
  await device.onInit();
  await device.onUninit();
  await device.onInit();
  assert.equal(additions, 2);
  assert.equal(values['measure_api_calls.maps'], 1);
  assert.equal(values['measure_api_remaining.maps'], CAPS.maps - 1);
});

test('an existing map counter retries a failed title update on restart without interrupting accounting', async () => {
  const requests = new RequestManager({ settings: settings() });
  const { device, values } = deviceHarness(requests);
  const titles = [];
  device.setCapabilityOptions = async (id, options) => {
    titles.push(options.title.ar);
    if (titles.length === 1) throw new Error('Temporarily unavailable');
  };
  await device.onInit();
  assert.equal(values['measure_api_calls.maps'], 0);
  assert.equal(device.getStoreValue('localized_map_counter_titles'), undefined);
  await device.onUninit();
  await device.onInit();
  assert.equal(device.getStoreValue('localized_map_counter_titles'), true);
  await device.onUninit();
  await device.onInit();
  assert.equal(titles.length, 4);
  assert.ok(titles.every(Boolean));
});

test('summary language follows Homey unless an existing override was selected', () => {
  const App = homeyClass('app.js');
  const app = new App();
  const store = settings();
  app.homey = { settings: store, i18n: { getLanguage: () => 'ar' } };
  assert.equal(app.language(), 'ar');
  for (const explicit of ['cs', 'en']) {
    store.set('summary_language', explicit);
    assert.equal(app.language(), explicit);
  }
  store.set('summary_language', 'auto');
  assert.equal(app.language(), 'ar');
});
