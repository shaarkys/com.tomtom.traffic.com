'use strict';

const TrafficError = require('./errors');

const inputBounds = {
  temperatureC: [-80, 65],
  windKmh: [0, 250],
  windDegrees: [0, 360],
  rainMmH: [0, 300],
  hvacKw: [0, 15],
  correctionPercent: [-30, 75],
};

function isoTimestamp(value) {
  if (typeof value !== 'string') return null;
  const date = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!date || !Number.isFinite(Date.parse(value))) return null;
  const midnight = new Date(`${date[1]}-${date[2]}-${date[3]}T00:00:00Z`);
  if (midnight.getUTCDate() !== Number(date[3])) return null;
  return new Date(value).toISOString();
}

function validateWeather(weather = {}) {
  if (!weather || typeof weather !== 'object' || Array.isArray(weather)) throw new TrafficError('INVALID_EV_WEATHER');
  const normalized = {};
  for (const [field, [minimum, maximum]] of Object.entries(inputBounds)) {
    const value = weather[field];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < minimum || value > maximum) throw new TrafficError('INVALID_EV_WEATHER');
    normalized[field] = (field === 'windDegrees' && value === 360) ? 0 : value;
  }
  for (const field of ['validFrom', 'validUntil']) {
    if (weather[field] === undefined) continue;
    const timestamp = isoTimestamp(weather[field]);
    if (!timestamp) throw new TrafficError('INVALID_EV_WEATHER');
    normalized[field] = timestamp;
  }
  if (normalized.validFrom && normalized.validUntil && normalized.validUntil <= normalized.validFrom) {
    throw new TrafficError('INVALID_EV_WEATHER');
  }
  return normalized;
}

function estimateHeadwind(weather, { origin, destination, waypoints }) {
  if (!weather.windKmh || weather.windDegrees === undefined || waypoints.length) return 0;
  const radians = Math.PI / 180;
  const lat = origin.latitude * radians;
  const nextLat = destination.latitude * radians;
  const dLat = nextLat - lat;
  const dLon = (destination.longitude - origin.longitude) * radians;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat) * Math.cos(nextLat) * Math.sin(dLon / 2) ** 2;
  const directKm = 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
  // The straight-line bearing is an approximation for a single regional leg.
  if (directKm < 1 || directKm > 300 || Math.abs(origin.latitude) >= 89) return 0;
  const heading = Math.atan2(
    Math.sin(dLon) * Math.cos(nextLat),
    Math.cos(lat) * Math.sin(nextLat) - Math.sin(lat) * Math.cos(nextLat) * Math.cos(dLon),
  );
  return weather.windKmh * Math.max(0, Math.cos(weather.windDegrees * radians - heading));
}

function weatherModel(profile, config, now) {
  const base = {
    status: 'none', adjusted: false, validUntil: null, auxiliaryKw: profile.auxiliaryKw, consumptionCurve: profile.consumptionCurve,
  };
  if (config.weatherMode === 'none') return base;
  const { weather } = config;
  const hasInput = Object.keys(inputBounds).some((field) => weather[field] !== undefined);
  if (!hasInput || (config.weatherMode === 'external' && (!weather.validFrom || !weather.validUntil))) {
    return { ...base, status: 'missing' };
  }
  const departure = config.departAt === 'now' ? now : Date.parse(config.departAt);
  if ((weather.validFrom && departure < Date.parse(weather.validFrom))
    || (weather.validUntil && departure >= Date.parse(weather.validUntil))) {
    return { ...base, status: 'stale' };
  }
  const rain = (weather.rainMmH ?? 0) * profile.rainPercentPerMmH;
  const wind = profile.headwindPercentPerKmh ? estimateHeadwind(weather, config) * profile.headwindPercentPerKmh : 0;
  const correction = Math.min(75, Math.max(-30, (weather.correctionPercent ?? 0) + rain + wind));
  const heating = weather.temperatureC === undefined ? 0
    : Math.max(0, profile.heatingReferenceC - weather.temperatureC) * profile.heatingKwPerDegree;
  const hvacKw = weather.hvacKw ?? Math.min(15, heating);
  const maxConsumption = Math.max(...profile.consumptionCurve.map(([, value]) => value));
  const minConsumption = Math.min(...profile.consumptionCurve.map(([, value]) => value));
  const scale = Math.min(100000 / maxConsumption, Math.max(0.01 / minConsumption, 1 + correction / 100));
  return {
    status: config.weatherMode,
    adjusted: scale !== 1 || hvacKw > 0,
    validUntil: weather.validUntil ?? null,
    auxiliaryKw: profile.auxiliaryKw + hvacKw,
    consumptionCurve: profile.consumptionCurve.map(([speed, value]) => [speed, value * scale]),
  };
}

module.exports = { isoTimestamp, validateWeather, weatherModel };
