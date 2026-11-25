'use strict';

const TrafficError = require('./errors');
const { coordinates } = require('./locations');
const { isoTimestamp, validateWeather } = require('./ev-weather');

const plugs = new Set([
  'Small_Paddle_Inductive', 'Large_Paddle_Inductive', 'IEC_60309_1_Phase', 'IEC_60309_3_Phase',
  'IEC_62196_Type_1_Outlet', 'IEC_62196_Type_2_Outlet', 'IEC_62196_Type_3_Outlet',
  'IEC_62196_Type_1_Connector_Cable_Attached', 'IEC_62196_Type_2_Connector_Cable_Attached',
  'IEC_62196_Type_3_Connector_Cable_Attached', 'Combo_to_IEC_62196_Type_1_Base', 'Combo_to_IEC_62196_Type_2_Base',
  'Type_E_French_Standard_CEE_7_5', 'Type_F_Schuko_CEE_7_4', 'Type_G_British_Standard_BS_1363',
  'Type_J_Swiss_Standard_SEV_1011', 'China_GB_Part_2', 'China_GB_Part_3', 'IEC_309_DC_Plug',
  'AVCON_Connector', 'Tesla_Connector', 'NEMA_5_20', 'CHAdeMO', 'SAE_J1772', 'TEPCO',
  'Better_Place_Socket', 'Marechal_Socket', 'Standard_Household_Country_Specific',
]);
const avoids = new Set([
  'tollRoads', 'motorways', 'ferries', 'unpavedRoads', 'carpools', 'alreadyUsedRoads',
  'borderCrossings', 'tunnels', 'carTrains', 'lowEmissionZones',
]);

function numeric(value, minimum, maximum, errorCode) {
  if (!Number.isFinite(value) || value < minimum || value > maximum) throw new TrafficError(errorCode);
  return value;
}

function label(value, required, code) {
  if (!required && value === undefined) return '';
  if (typeof value !== 'string' || value.length > 120 || (required && !value.trim())) throw new TrafficError(code);
  return value.trim();
}

function socToKwh(percent, capacityKwh) {
  return (percent / 100) * capacityKwh;
}

function kwhToSoc(energyKwh, capacityKwh) {
  return 100 * (energyKwh / capacityKwh);
}

function validateTargetSoc(value) {
  if (value >= 100) throw new TrafficError('INVALID_EV_TARGET_SOC');
  return numeric(value, 0, 100, 'INVALID_EV_TARGET_SOC');
}

function validateConsumptionCurve(values) {
  const code = 'INVALID_EV_CONSUMPTION_CURVE';
  if (!Array.isArray(values) || values.length < 1 || values.length > 25) throw new TrafficError(code);
  const curve = values.map((point) => {
    if (!Array.isArray(point) || point.length !== 2) throw new TrafficError(code);
    return [numeric(point[0], 0, 255, code), numeric(point[1], 0.01, 100000, code)];
  }).sort((a, b) => a[0] - b[0]);
  if (curve.some((point, index) => index > 0 && point[0] === curve[index - 1][0])) throw new TrafficError(code);
  if (curve.length > 1) {
    const [[firstSpeed, firstValue], [secondSpeed, secondValue]] = curve;
    const atZero = firstValue - firstSpeed * ((secondValue - firstValue) / (secondSpeed - firstSpeed));
    if (atZero < -1e-9 || curve.at(-1)[1] < curve.at(-2)[1]) throw new TrafficError(code);
  }
  return curve;
}

function validateChargingCurve(values = [], peakKw) {
  const code = 'INVALID_EV_CHARGING_CURVE';
  if (!Array.isArray(values) || values.length > 20 || values.length === 1) throw new TrafficError(code);
  return values.map((point, index) => {
    if (!Array.isArray(point) || point.length !== 2) throw new TrafficError(code);
    const soc = numeric(point[0], 0, 100, code);
    if (index === 0 ? soc !== 0 : soc <= values[index - 1][0]) throw new TrafficError(code);
    return [soc, numeric(point[1], 0.001, peakKw, code)];
  });
}

function normalizedRange(range) {
  const code = 'INVALID_EV_CONNECTORS';
  const minimum = numeric(range?.minVoltageInV, 0, 10000, code);
  const maximum = numeric(range?.maxVoltageInV, 0, 10000, code);
  if (maximum !== 0 && maximum <= minimum) throw new TrafficError(code);
  return { minVoltageInV: minimum, maxVoltageInV: maximum };
}

function duplicateConnector(a, b) {
  if (a.currentType !== b.currentType || !a.plugTypes.some((plug) => b.plugTypes.includes(plug))) return false;
  const aMin = a.voltageRange?.minVoltageInV ?? 0;
  const bMin = b.voltageRange?.minVoltageInV ?? 0;
  const aMax = a.voltageRange?.maxVoltageInV || Infinity;
  const bMax = b.voltageRange?.maxVoltageInV || Infinity;
  return aMin < bMax && bMin < aMax;
}

function validateConnectors(values, maxDcKw) {
  const code = 'INVALID_EV_CONNECTORS';
  if (!Array.isArray(values) || !values.length || values.length > 20) throw new TrafficError(code);
  const connectors = values.map((entry) => {
    if (!['AC1', 'AC3', 'DC'].includes(entry?.currentType) || !Array.isArray(entry.plugTypes)
      || !entry.plugTypes.length || !entry.plugTypes.every((value) => plugs.has(value))
      || entry.batteryCurve !== undefined) throw new TrafficError(code);
    const limit = entry.currentType === 'DC' ? maxDcKw : 1000;
    const maxPowerInkW = numeric(entry.maxPowerInkW ?? (entry.currentType === 'DC' ? limit : undefined), 0.001, limit, code);
    const result = { currentType: entry.currentType, plugTypes: [...new Set(entry.plugTypes)], maxPowerInkW };
    for (const [field, minimum, maximum] of [
      ['efficiency', Number.MIN_VALUE, 1], ['baseLoadInkW', 0, maxPowerInkW],
      ['maxVoltageInV', 0, 10000], ['maxCurrentInA', 0, 10000],
    ]) {
      if (entry[field] !== undefined) result[field] = numeric(entry[field], minimum, maximum, code);
    }
    if (entry.voltageRange !== undefined) result.voltageRange = normalizedRange(entry.voltageRange);
    return result;
  });
  if (connectors.some((entry, index) => connectors.slice(0, index).some((other) => duplicateConnector(entry, other)))) {
    throw new TrafficError(code);
  }
  return connectors;
}

function validateProfile(profile) {
  const code = 'INVALID_EV_PROFILE';
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new TrafficError(code);
  const name = label(profile.name, true, code);
  const maxDcKw = numeric(profile.maxDcKw, 0, 2000, code);
  const connectors = validateConnectors(profile.connectors, maxDcKw);
  const peakKw = maxDcKw || Math.max(...connectors.map((entry) => entry.maxPowerInkW));
  const result = {
    name,
    manufacturer: label(profile.manufacturer, false, code),
    model: label(profile.model, false, code),
    capacityKwh: numeric(profile.capacityKwh, 0.1, 2000, code),
    currentSoc: numeric(profile.currentSoc, 0, 100, code),
    targetSoc: validateTargetSoc(profile.targetSoc),
    stopSoc: numeric(profile.stopSoc, 0, 100, code),
    maxDcKw,
    connectors,
    consumptionCurve: validateConsumptionCurve(profile.consumptionCurve),
    chargingCurve: validateChargingCurve(profile.chargingCurve, peakKw),
    auxiliaryKw: numeric(profile.auxiliaryKw ?? 0, 0, 100, code),
    safetyMargin: numeric(profile.safetyMargin ?? 0, 0, 100, code),
    rainPercentPerMmH: numeric(profile.rainPercentPerMmH ?? 0, 0, 5, code),
    headwindPercentPerKmh: numeric(profile.headwindPercentPerKmh ?? 0, 0, 2, code),
    heatingKwPerDegree: numeric(profile.heatingKwPerDegree ?? 0, 0, 2, code),
    heatingReferenceC: numeric(profile.heatingReferenceC ?? 18, -20, 35, code),
  };
  if (profile.id !== undefined) result.id = label(profile.id, true, code);
  if (profile.vehicleWeight !== undefined) {
    result.vehicleWeight = numeric(profile.vehicleWeight, 1, 100000, 'INVALID_EV_EFFICIENCY');
    if (!Number.isInteger(result.vehicleWeight)) throw new TrafficError('INVALID_EV_EFFICIENCY');
  }
  for (const [drive, regen] of [['accelerationEfficiency', 'decelerationEfficiency'], ['uphillEfficiency', 'downhillEfficiency']]) {
    if (profile[drive] === undefined && profile[regen] === undefined) continue;
    if (!result.vehicleWeight) throw new TrafficError('INVALID_EV_EFFICIENCY');
    result[drive] = numeric(profile[drive], 0.01, 1, 'INVALID_EV_EFFICIENCY');
    result[regen] = numeric(profile[regen], 0.01, 1 / result[drive], 'INVALID_EV_EFFICIENCY');
  }
  return result;
}

function validateDeparture(value) {
  const timestamp = value === 'now' ? value : isoTimestamp(value);
  if (!timestamp) throw new TrafficError('INVALID_EV_DEPARTURE');
  return timestamp;
}

function validateConfig(config, profile) {
  const code = 'INVALID_EV_JOURNEY';
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TrafficError(code);
  const strategy = config.strategy ?? 'automaticFastest';
  const weatherMode = config.weatherMode ?? 'none';
  const avoid = config.avoid ?? [];
  const waypoints = config.waypoints ?? [];
  if (!['automaticFastest', 'manualFastest'].includes(strategy) || !['none', 'manual', 'external'].includes(weatherMode)
    || !Array.isArray(avoid) || !avoid.every((value) => avoids.has(value)) || !Array.isArray(waypoints) || waypoints.length > 150) {
    throw new TrafficError(code);
  }
  const points = [config.origin, ...waypoints, config.destination].map((point) => coordinates(point?.latitude, point?.longitude, point?.label));
  const result = {
    origin: points[0],
    destination: points.at(-1),
    waypoints: points.slice(1, -1),
    avoid: [...new Set(avoid)].sort(),
    departAt: validateDeparture(config.departAt ?? 'now'),
    strategy,
    weatherMode,
    weather: validateWeather(config.weather),
    chargingTimeOffsetInSec: numeric(config.chargingTimeOffsetInSec ?? 60, 0, 86400, code),
  };
  if (!Number.isInteger(result.chargingTimeOffsetInSec)) throw new TrafficError(code);
  if (config.name !== undefined) result.name = label(config.name, true, code);
  if (config.profileId !== undefined) result.profileId = label(config.profileId, true, code);
  if (config.targetSoc !== undefined) result.targetSoc = validateTargetSoc(config.targetSoc);
  if (config.criticalTargetSoc !== undefined) {
    result.criticalTargetSoc = numeric(config.criticalTargetSoc, 0, result.targetSoc ?? profile?.targetSoc ?? 100, code);
    validateTargetSoc(result.criticalTargetSoc);
  }
  if (config.firstStopSoc !== undefined) result.firstStopSoc = numeric(config.firstStopSoc, 0, profile?.stopSoc ?? 100, code);
  return result;
}

module.exports = {
  validateProfile, validateConfig, validateDeparture, validateTargetSoc, socToKwh, kwhToSoc,
};
