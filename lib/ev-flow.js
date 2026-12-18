'use strict';

const TrafficError = require('./errors');
const { validateDeparture, validateTargetSoc } = require('./ev-model');
const { validateWeather } = require('./ev-weather');
const { kilometersToMiles } = require('./units');

const STORE_KEY = 'ev_flow_state';
const HYSTERESIS = 1;
const THRESHOLD = 'ev_departure_soc_crossed';
const RESULT_TOKEN_TYPES = {
  distance_km: 'number',
  distance_mi: 'number',
  driving_time_minutes: 'number',
  charging_time_minutes: 'number',
  total_time_minutes: 'number',
  energy_consumption_kwh: 'number',
  current_soc_percent: 'number',
  required_departure_soc_percent: 'number',
  arrival_soc_percent: 'number',
  target_arrival_soc_percent: 'number',
  additional_charge_kwh: 'number',
  charging_stops_count: 'number',
  departure_time: 'string',
  estimated_arrival_time: 'string',
  journey_feasible: 'boolean',
  charging_required: 'boolean',
  calculation_status: 'string',
  automatic_error: 'string',
  departure_estimate_error: 'string',
  charging_stop_summary: 'string',
  weather_status: 'string',
  weather_adjusted: 'boolean',
  calculated_at: 'string',
};
const isTokenValue = {
  number: Number.isFinite,
  string: (value) => typeof value === 'string',
  boolean: (value) => typeof value === 'boolean',
};

function resultTokens(result, fields = Object.keys(RESULT_TOKEN_TYPES)) {
  const tokens = {};
  for (const key of fields) {
    const type = RESULT_TOKEN_TYPES[key];
    const value = key === 'distance_mi' ? kilometersToMiles(result.distance_km) : result[key];
    if (isTokenValue[type](value)) {
      tokens[key] = key === 'charging_stop_summary' ? value.slice(0, 1000) : value;
    }
  }
  return tokens;
}

function percent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function requiredPercent(value) {
  if (!percent(value)) throw new TrafficError('INVALID_EV_SOC');
  return value;
}

function freshResult(device) {
  if (!device.fresh()) throw new TrafficError('DATA_NOT_FRESH');
  return device.lastResult();
}

function booleanResult(device, key) {
  const value = freshResult(device)[key];
  if (typeof value !== 'boolean') throw new TrafficError('INCOMPLETE_ROUTE_RESULT');
  return value;
}

function registerEvFlows(app) {
  const { homey } = app;
  const listen = (card, listener) => card.registerRunListener(async (args) => {
    try {
      return await listener(args);
    } catch (error) {
      throw TrafficError.forUser(homey, error);
    }
  });
  const action = (id, listener) => listen(homey.flow.getActionCard(id), listener);
  const condition = (id, listener) => listen(homey.flow.getConditionCard(id), listener);

  action('ev_calculate', async ({ device }) => ({ ...resultTokens(await device.calculate()), data_fresh: device.fresh() }));
  action('ev_refresh', async ({ device }) => {
    await device.calculate();
  });
  action('ev_last_result', ({ device }) => ({ ...resultTokens(device.lastResult()), data_fresh: device.fresh() }));
  action('ev_set_soc', async ({ device, soc }) => {
    await device.setSoc(requiredPercent(soc));
  });
  action('ev_set_target_soc', async ({ device, soc }) => {
    await device.updateConfig({ targetSoc: validateTargetSoc(soc) });
  });
  action('ev_set_departure', async ({ device, departure }) => {
    await device.updateConfig({ departAt: validateDeparture(typeof departure === 'string' ? departure.trim() : departure) });
  });
  action('ev_set_weather', async ({
    device, temperature, wind_speed: windSpeed, wind_direction: windDirection, rain, hvac, correction, valid_from: validFrom, valid_until: validUntil,
  }) => {
    if (!validFrom || !validUntil) throw new TrafficError('INVALID_EV_WEATHER');
    const weather = validateWeather({
      temperatureC: temperature,
      windKmh: windSpeed,
      windDegrees: windDirection,
      rainMmH: rain,
      hvacKw: hvac,
      correctionPercent: correction,
      validFrom,
      validUntil,
    });
    await device.updateConfig({ weatherMode: 'external', weather });
  });

  condition('ev_can_reach_without_charging', ({ device }) => booleanResult(device, 'without_charging'));
  condition('ev_soc_sufficient', ({ device }) => booleanResult(device, 'journey_feasible'));
  condition('ev_charging_required', ({ device }) => booleanResult(device, 'charging_required'));
  condition('ev_weather_adjusted', ({ device }) => booleanResult(device, 'weather_adjusted'));
  condition('ev_data_fresh', ({ device }) => device.fresh());
  condition('ev_arrival_below_threshold', ({ device, threshold }) => {
    const { arrival_soc_percent: arrival } = freshResult(device);
    if (!Number.isFinite(arrival)) throw new TrafficError('INCOMPLETE_ROUTE_RESULT');
    return arrival < requiredPercent(threshold);
  });

  homey.flow.getDeviceTriggerCard(THRESHOLD).registerRunListener(async (args, state) => (
    args.direction === state?.direction && args.threshold === state?.threshold
  ));
}

function triggerError(device, operation, error) {
  const cause = error instanceof TrafficError ? error.code : error?.name || 'Error';
  device.error(`EV Flow ${operation} failed`, cause);
}

async function emit(device, id, tokens, state) {
  try {
    await device.homey.flow.getDeviceTriggerCard(id).trigger(device, tokens, state);
  } catch (error) {
    triggerError(device, id, error);
  }
}

async function emitEvStatus(device, oldStatus, newStatus, isCurrent = () => true) {
  if (oldStatus && newStatus && oldStatus !== newStatus && isCurrent()) {
    await emit(device, 'ev_status_changed', { previous_status: oldStatus, calculation_status: newStatus });
  }
}

function infeasibility(result) {
  if (result?.calculation_status === 'infeasible') return true;
  if (['feasible', 'needs_departure_charge', 'charging_planned'].includes(result?.calculation_status)) return false;
  return null;
}

async function observeThresholds(device, history, value) {
  const crossings = [];
  let args;
  try {
    args = await device.homey.flow.getDeviceTriggerCard(THRESHOLD).getArgumentValues(device);
  } catch (error) {
    triggerError(device, 'reading thresholds', error);
    return { history, crossings };
  }
  const nextHistory = {};
  for (const { direction, threshold } of args) {
    if (!['above', 'below'].includes(direction) || !percent(threshold)) continue;
    const key = `${direction}:${threshold}`;
    if (Object.hasOwn(nextHistory, key)) continue;
    const previous = history[key];
    if (!Number.isFinite(value)) {
      if (previous) nextHistory[key] = previous;
      continue;
    }
    const above = direction === 'above';
    const crossed = above ? value > threshold : value < threshold;
    const rearmed = above ? value <= Math.max(0, threshold - HYSTERESIS) : value >= threshold + HYSTERESIS;
    if (crossed && previous?.armed) {
      crossings.push({
        direction, threshold, previous_value: previous.value, current_value: value,
      });
    }
    nextHistory[key] = { value, armed: crossed ? false : !previous || previous.armed || rearmed };
  }
  return { history: nextHistory, crossings };
}

async function emitEvTransitions(device, result, { scope = '', isCurrent = () => true } = {}) {
  if (!result?.calculated_at || !isCurrent()) return;
  const stored = device.getStoreValue(STORE_KEY);
  const baseline = stored?.version === 1 && stored.scope === scope ? stored : {};
  if (baseline.calculatedAt === result.calculated_at) return;

  const requiredSoc = result.required_departure_soc_percent;
  const charging = result.charging_required;
  const wasChargingArmed = baseline.chargingArmed ?? null;
  const hasReserve = Number.isFinite(requiredSoc) && result.current_soc_percent - requiredSoc >= HYSTERESIS;
  let chargingArmed = wasChargingArmed;
  if (charging === true) chargingArmed = false;
  else if (charging === false && (wasChargingArmed === null || hasReserve)) chargingArmed = true;

  const infeasible = infeasibility(result);
  const wasInfeasible = baseline.infeasible ?? null;
  const thresholds = await observeThresholds(device, baseline.thresholds || {}, requiredSoc);
  if (!isCurrent()) return;

  try {
    await device.setStoreValue(STORE_KEY, {
      version: 1,
      scope,
      calculatedAt: result.calculated_at,
      chargingArmed,
      infeasible: infeasible ?? wasInfeasible,
      thresholds: thresholds.history,
    });
  } catch (error) {
    triggerError(device, 'saving transition baseline', error);
    if (isCurrent()) await emit(device, 'ev_calculation_completed', { ...resultTokens(result), data_fresh: device.fresh() });
    return;
  }

  if (isCurrent()) await emit(device, 'ev_calculation_completed', { ...resultTokens(result), data_fresh: device.fresh() });
  const statusFields = ['calculation_status', 'calculated_at'];
  const chargeFields = [...statusFields, 'current_soc_percent', 'required_departure_soc_percent'];
  if (isCurrent() && charging === true && wasChargingArmed === true) {
    await emit(device, 'ev_charging_became_required', resultTokens(result, [...chargeFields, 'additional_charge_kwh']));
  }
  if (isCurrent() && infeasible === true && wasInfeasible === false) {
    await emit(device, 'ev_became_infeasible', resultTokens(result, chargeFields));
  }
  for (const crossing of thresholds.crossings) {
    if (!isCurrent()) return;
    const { direction, threshold } = crossing;
    await emit(device, THRESHOLD, { ...resultTokens(result, statusFields), ...crossing }, { direction, threshold });
  }
}

module.exports = { registerEvFlows, emitEvTransitions, emitEvStatus };
