'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { registerEvFlows, emitEvTransitions, emitEvStatus } = require('../lib/ev-flow');
const { tags } = require('../lib/language');

const flowPath = path.join(__dirname, '..', '.homeycompose', 'flow');
const readCard = (type, id) => JSON.parse(fs.readFileSync(path.join(flowPath, type, `${id}.json`), 'utf8'));

function fixture() {
  const listeners = new Map();
  const events = [];
  const thresholds = [{ direction: 'above', threshold: 50 }];
  const calls = [];
  const errors = [];
  const values = new Map();
  const card = (id) => ({
    registerRunListener: (listener) => listeners.set(id, listener),
    getArgumentValues: async () => thresholds,
    trigger: async (device, tokens, state) => {
      const definition = readCard('triggers', id);
      for (const [token, value] of Object.entries(tokens)) {
        assert.equal(typeof value, definition.tokens.find((item) => item.name === token)?.type, token);
      }
      events.push({ id, tokens, state });
    },
  });
  const homey = {
    flow: { getActionCard: card, getConditionCard: card, getDeviceTriggerCard: card },
    __: (key, params) => params?.reason || key,
  };
  const device = {
    homey,
    error: (...args) => errors.push(args),
    getStoreValue: (key) => values.get(key),
    setStoreValue: async (key, value) => {
      values.set(key, structuredClone(value));
    },
    fresh: () => true,
  };
  registerEvFlows({ homey });
  const run = (id, args = {}) => listeners.get(id)({ device, ...args });
  return {
    device, events, thresholds, calls, errors, listeners, run,
  };
}

function result(calculation, status, charging, required, current = 60) {
  return {
    calculation_status: status,
    charging_required: charging,
    required_departure_soc_percent: required,
    current_soc_percent: current,
    calculated_at: new Date(Date.UTC(2028, 0, 1, 0, 0, calculation)).toISOString(),
  };
}

test('EV Flow actions expose typed bounded tokens, keep unknowns absent and label past results stale', async () => {
  const { device, run, calls } = fixture();
  const snapshot = {
    ...result(1, 'unknown', null, null),
    data_fresh: true,
    energy_consumption_kwh: 0,
    arrival_soc_percent: NaN,
    journey_feasible: false,
    charging_stop_summary: 'x'.repeat(1500),
    stops: ['private'],
    unbounded: 'not a Flow token',
  };
  device.calculate = async () => {
    calls.push('calculate');
    return snapshot;
  };
  device.lastResult = () => snapshot;
  const tokens = await run('ev_calculate');
  assert.deepEqual(tokens, {
    calculation_status: 'unknown',
    calculated_at: snapshot.calculated_at,
    current_soc_percent: 60,
    energy_consumption_kwh: 0,
    journey_feasible: false,
    charging_stop_summary: 'x'.repeat(1000),
    data_fresh: true,
  });
  device.fresh = () => false;
  assert.deepEqual(await run('ev_last_result'), { ...tokens, data_fresh: false });
  assert.equal(await run('ev_refresh'), undefined);
  assert.deepEqual(calls, ['calculate', 'calculate']);
});

test('EV Flow input actions map fields without a route request and reject invalid inputs', async () => {
  const { device, run, calls } = fixture();
  device.setSoc = async (soc) => calls.push(soc);
  device.updateConfig = async (patch) => calls.push(patch);
  await run('ev_set_soc', { soc: 0 });
  await run('ev_set_soc', { soc: 100 });
  await run('ev_set_target_soc', { soc: 18.5 });
  await run('ev_set_departure', { departure: ' now ' });
  await run('ev_set_departure', { departure: '2028-01-01T14:00:00+02:00' });
  await run('ev_set_weather', {
    temperature: 0,
    wind_speed: 12,
    wind_direction: 180,
    rain: 0,
    hvac: 1.5,
    correction: -3,
    valid_from: '2028-01-01T12:00:00Z',
    valid_until: '2028-01-01T13:00:00Z',
  });
  assert.deepEqual(calls, [0, 100, { targetSoc: 18.5 }, { departAt: 'now' }, { departAt: '2028-01-01T12:00:00.000Z' }, {
    weatherMode: 'external',
    weather: {
      temperatureC: 0,
      windKmh: 12,
      windDegrees: 180,
      rainMmH: 0,
      hvacKw: 1.5,
      correctionPercent: -3,
      validFrom: '2028-01-01T12:00:00.000Z',
      validUntil: '2028-01-01T13:00:00.000Z',
    },
  }]);
  for (const soc of [null, '', '60', -1, 101, Infinity]) {
    await assert.rejects(run('ev_set_soc', { soc }), { code: 'INVALID_EV_SOC' });
  }
  await assert.rejects(run('ev_set_target_soc', { soc: 100 }), { code: 'INVALID_EV_TARGET_SOC' });
  await assert.rejects(run('ev_set_departure', { departure: '2028-01-01' }), { code: 'INVALID_EV_DEPARTURE' });
  await assert.rejects(run('ev_set_weather', { temperature: 3 }), { code: 'INVALID_EV_WEATHER' });
  await assert.rejects(run('ev_set_weather', {
    rain: -5, valid_from: '2028-01-01T12:00:00Z', valid_until: '2028-01-01T13:00:00Z',
  }), { code: 'INVALID_EV_WEATHER' });
  assert.equal(calls.length, 6);
});

test('EV conditions use fresh snapshots and distinguish false from unknown', async () => {
  const { device, run } = fixture();
  const snapshot = {
    without_charging: false,
    journey_feasible: true,
    charging_required: true,
    weather_adjusted: false,
    arrival_soc_percent: 0,
  };
  device.lastResult = () => snapshot;
  assert.equal(await run('ev_can_reach_without_charging'), false);
  assert.equal(await run('ev_soc_sufficient'), true);
  assert.equal(await run('ev_charging_required'), true);
  assert.equal(await run('ev_weather_adjusted'), false);
  assert.equal(await run('ev_arrival_below_threshold', { threshold: 5 }), true);
  assert.equal(await run('ev_arrival_below_threshold', { threshold: 0 }), false);
  snapshot.charging_required = null;
  snapshot.arrival_soc_percent = null;
  await assert.rejects(run('ev_charging_required'), { code: 'INCOMPLETE_ROUTE_RESULT' });
  await assert.rejects(run('ev_arrival_below_threshold', { threshold: 5 }), { code: 'INCOMPLETE_ROUTE_RESULT' });
  device.fresh = () => false;
  assert.equal(await run('ev_data_fresh'), false);
  await assert.rejects(run('ev_soc_sufficient'), { code: 'DATA_NOT_FRESH' });
});

test('EV calculation triggers persist baselines, deduplicate and rearm outside hysteresis', async () => {
  const {
    device, events, thresholds, listeners, errors,
  } = fixture();
  thresholds.push({ ...thresholds[0] }, { direction: 'below', threshold: 40 });
  const scope = { scope: 'same-journey' };
  const samples = [
    result(1, 'feasible', false, 45),
    result(2, 'charging_planned', true, 51, 50),
    result(3, 'feasible', false, 49.8, 50),
    result(4, 'charging_planned', true, 51, 50),
    result(5, 'feasible', false, 38, 40),
    result(6, 'infeasible', true, 101, 100),
    result(7, 'unknown', null, null),
    result(8, 'infeasible', true, 101, 100),
  ];
  let deviceAfterRestart = device;
  for (const [index, sample] of samples.entries()) {
    if (index === 2) deviceAfterRestart = { ...device };
    await emitEvTransitions(deviceAfterRestart, sample, scope);
  }
  await emitEvTransitions(deviceAfterRestart, samples.at(-1), scope);
  assert.deepEqual(errors, []);
  assert.equal(events.filter(({ id }) => id === 'ev_calculation_completed').length, samples.length);
  assert.equal(events.filter(({ id }) => id === 'ev_charging_became_required').length, 2);
  assert.equal(events.filter(({ id }) => id === 'ev_became_infeasible').length, 1);
  const crossings = events.filter(({ id }) => id === 'ev_departure_soc_crossed');
  assert.deepEqual(crossings.map(({ tokens, state }) => [state.direction, state.threshold, tokens.previous_value, tokens.current_value]), [
    ['above', 50, 45, 51],
    ['below', 40, 51, 38],
    ['above', 50, 38, 101],
  ]);
  const threshold = listeners.get('ev_departure_soc_crossed');
  assert.equal(await threshold({ direction: 'above', threshold: 50 }, crossings[0].state), true);
  assert.equal(await threshold({ direction: 'below', threshold: 50 }, crossings[0].state), false);
});

test('EV transitions initialize after a scope change and obsolete calculations publish no events', async () => {
  const { device, events, errors } = fixture();
  const feasible = result(1, 'feasible', false, 45);
  const infeasible = result(2, 'infeasible', true, 102);
  await emitEvTransitions(device, feasible, { scope: 'route-1' });
  await emitEvTransitions(device, infeasible, { scope: 'route-2' });
  await emitEvTransitions(device, feasible, { scope: 'route-2', isCurrent: () => false });
  await emitEvStatus(device, null, 'pending');
  await emitEvStatus(device, 'infeasible', 'infeasible');
  await emitEvStatus(device, 'infeasible', 'stale', () => false);
  await emitEvStatus(device, 'infeasible', 'stale');
  assert.deepEqual(errors, []);
  assert.deepEqual(events.map(({ id }) => id), ['ev_calculation_completed', 'ev_calculation_completed', 'ev_status_changed']);
  assert.deepEqual(events.at(-1).tokens, { previous_status: 'infeasible', calculation_status: 'stale' });
});

test('EV Compose cards are device-scoped and use translated labels for all app languages', () => {
  const { listeners } = fixture();
  const checkTranslations = (value) => {
    if (!value || typeof value !== 'object') return;
    if (Object.hasOwn(value, 'en')) {
      for (const locale of Object.keys(tags)) assert.ok(value[locale]?.trim(), `${locale} for ${value.en}`);
      return;
    }
    Object.values(value).forEach(checkTranslations);
  };
  for (const type of ['actions', 'conditions', 'triggers']) {
    for (const file of fs.readdirSync(path.join(flowPath, type)).filter((name) => name.startsWith('ev_'))) {
      const id = path.basename(file, '.json');
      const card = readCard(type, id);
      assert.deepEqual(card.args[0], { name: 'device', type: 'device', filter: 'driver_id=ev_journey' });
      checkTranslations(card);
      if (card.args.length > 1) {
        const placeholders = card.args.slice(1).map(({ name }) => `[[${name}]]`).sort();
        for (const locale of Object.keys(tags)) {
          assert.deepEqual(card.titleFormatted[locale].match(/\[\[\w+\]\]/g).sort(), placeholders, `${id} (${locale})`);
        }
      }
      if (type !== 'triggers') assert.ok(listeners.has(id), id);
    }
  }
  const capabilityPath = path.join(flowPath, '..', 'capabilities');
  for (const file of fs.readdirSync(capabilityPath).filter((name) => name.startsWith('ev_'))) {
    checkTranslations(JSON.parse(fs.readFileSync(path.join(capabilityPath, file), 'utf8')));
  }
  assert.deepEqual(readCard('actions', 'ev_calculate').tokens, readCard('actions', 'ev_last_result').tokens);
  assert.deepEqual(readCard('actions', 'ev_calculate').tokens, readCard('triggers', 'ev_calculation_completed').tokens);
});
