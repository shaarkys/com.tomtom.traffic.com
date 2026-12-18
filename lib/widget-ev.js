'use strict';

const { catalog } = require('./language');
const TrafficError = require('./errors');

const RESULT_STATUSES = new Set([
  'feasible', 'needs_departure_charge', 'charging_planned', 'infeasible', 'unknown',
  'critical_reserve_only', 'automatic_unavailable',
]);
const REFRESH_ERRORS = {
  EV_SOC_STALE: 'EV_SOC_STALE',
  EV_INPUT_CHANGED: 'EV_INPUT_CHANGED',
  INVALID_EV_DEPARTURE: 'INVALID_EV_DEPARTURE',
  API_KEY_REQUIRED: 'EV_WIDGET_KEY',
  INVALID_API_KEY: 'EV_WIDGET_KEY',
  PRODUCT_ACCESS_DENIED: 'EV_WIDGET_KEY',
  QUOTA_LIMIT: 'EV_WIDGET_QUOTA',
  RATE_OR_QUOTA_LIMIT: 'EV_WIDGET_QUOTA',
  BUDGET_LEDGER_INVALID: 'EV_WIDGET_QUOTA',
  STOPPED: 'EV_WIDGET_DEVICE_NOT_FOUND',
};

function evDevice(homey, id) {
  if (typeof id === 'string' && id && id.length <= 128) {
    try {
      const device = homey.drivers.getDriver('ev_journey').getDeviceById(id);
      if (device && !device.stopped) return device;
    } catch { /* Homey can throw if the selected device was deleted. */ }
  }
  throw new TrafficError('EV_WIDGET_DEVICE_NOT_FOUND');
}

function freshResult(device) {
  return device.snapshot?.result && device.fresh() ? device.snapshot.result : null;
}

function mapFrame(device, fresh) {
  const image = device.routeImage;
  const revision = device.evMapSnapshot?.mapRevision;
  if (!device.mapEnabled || !fresh || !revision || image?.pending || image?.revision !== revision) return null;
  if (!Buffer.isBuffer(image.buffer) || !image.buffer.length || image.buffer.length > 2 * 1024 * 1024) return null;
  return image;
}

function mapState(device, result) {
  if (!device.mapEnabled) return { state: 'disabled', revision: null };
  if (!result) return { state: 'waiting', revision: null };
  const frame = mapFrame(device, true);
  if (frame) return { state: 'ready', revision: frame.revision };
  if (device.routeImage?.pending) return { state: 'loading', revision: null };
  const unavailable = device.evMapSnapshot?.mapRevision || device.routeImage?.message === 'ROUTE MAP UNAVAILABLE';
  return { state: unavailable ? 'unavailable' : 'waiting', revision: null };
}

function nonnegative(value, max = Infinity) {
  return Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

function snapshot(device, homey) {
  const result = freshResult(device);
  const language = homey.app.language();
  const explicit = ['en', 'cs'].includes(homey.settings.get('summary_language'));
  const calculatedAt = device.snapshot?.account === homey.app.evAccount ? Date.parse(device.snapshot?.result?.calculated_at) : NaN;
  let status = 'pending';
  if (result) status = RESULT_STATUSES.has(device.status) ? device.status : 'unknown';
  else if (device.status === 'error') status = 'error';
  else if (device.status === 'stale' || Number.isFinite(calculatedAt)) status = 'stale';
  return {
    name: device.getName(),
    language,
    ...(explicit ? { words: catalog(language).evWidget } : {}),
    timeZone: homey.clock.getTimezone(),
    status,
    fresh: Boolean(result),
    calculatedAt: Number.isFinite(calculatedAt) ? calculatedAt : null,
    currentSoc: nonnegative(device.getCapabilityValue('ev_current_soc'), 100),
    socStale: device.getCapabilityValue('ev_soc_status') === 'stale',
    requiredDepartureSoc: nonnegative(result?.required_departure_soc_percent),
    arrivalSoc: nonnegative(result?.arrival_soc_percent, 100),
    chargingStops: Number.isInteger(result?.charging_stops_count) ? nonnegative(result.charging_stops_count) : null,
    journeyMinutes: nonnegative(result?.total_time_minutes),
    distanceKm: nonnegative(result?.distance_km),
    distanceUnit: device.distanceUnit(),
    map: mapState(device, result),
  };
}

module.exports = {
  async getJourney({ homey, params }) {
    const device = evDevice(homey, params.id);
    try {
      return snapshot(device, homey);
    } catch {
      throw new TrafficError('EV_WIDGET_FAILED');
    }
  },
  async getMap({ homey, params, query }) {
    const device = evDevice(homey, params.id);
    let frame;
    try {
      frame = mapFrame(device, Boolean(freshResult(device)));
    } catch {
      throw new TrafficError('EV_WIDGET_FAILED');
    }
    if (!frame || frame.revision !== query?.revision) return { revision: null, image: null };
    return { revision: frame.revision, image: `data:image/png;base64,${frame.buffer.toString('base64')}` };
  },
  async refreshJourney({ homey, params }) {
    const device = evDevice(homey, params.id);
    try {
      await device.calculate();
      if (device.stopped) throw new TrafficError('STOPPED');
      return snapshot(device, homey);
    } catch (error) {
      const code = error instanceof TrafficError && Object.hasOwn(REFRESH_ERRORS, error.code) && REFRESH_ERRORS[error.code];
      throw new TrafficError(code || 'EV_WIDGET_FAILED');
    }
  },
};
