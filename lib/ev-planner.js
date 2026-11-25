'use strict';

const TrafficError = require('./errors');
const { itineraryMap } = require('./ev-geometry');
const {
  validateProfile, validateConfig, socToKwh, kwhToSoc,
} = require('./ev-model');
const { isoTimestamp, weatherModel } = require('./ev-weather');

const product = 'evrouting';
const maxResponseBytes = 2 * 1024 * 1024;
const efficiencyFields = ['vehicleWeight', 'accelerationEfficiency', 'decelerationEfficiency', 'uphillEfficiency', 'downhillEfficiency'];

const numberOrNull = (value) => (Number.isFinite(value) ? value : null);
const nonnegative = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
const minutes = (seconds) => (seconds === null ? null : seconds / 60);
const boundedSoc = (energy, capacity) => (energy === null || energy < 0 || energy > capacity ? null : kwhToSoc(energy, capacity));

function floatingTolerance(a, b = a) {
  return Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b)) * 8;
}

function below(a, b) {
  return b - a > floatingTolerance(a, b);
}

function roundUpToTenth(value) {
  return Math.max(0, Math.ceil((value - floatingTolerance(value)) * 10) / 10);
}

function requestData(config, profile, model, key, strategy, targetSoc) {
  const path = [config.origin, ...config.waypoints, config.destination]
    .map(({ latitude, longitude }) => `${latitude.toFixed(7)},${longitude.toFixed(7)}`).join(':');
  const url = new URL(`https://api.tomtom.com/routing/1/calculateLongDistanceEVRoute/${path}/json`);
  const parameters = {
    key,
    // The endpoint still lists this deprecated parameter as required.
    vehicleEngineType: 'electric',
    constantSpeedConsumptionInkWhPerHundredkm: model.consumptionCurve.map((point) => point.join(',')).join(':'),
    currentChargeInkWh: socToKwh(profile.currentSoc, profile.capacityKwh),
    maxChargeInkWh: profile.capacityKwh,
    minChargeAtDestinationInkWh: socToKwh(targetSoc, profile.capacityKwh),
    minChargeAtChargingStopsInkWh: socToKwh(profile.stopSoc, profile.capacityKwh),
    auxiliaryPowerInkW: model.auxiliaryKw,
    departAt: config.departAt,
    chargingStopsStrategy: strategy,
    routeRepresentation: 'encodedPolyline',
  };
  if (config.criticalTargetSoc !== undefined) {
    parameters.criticalMinChargeAtDestinationInkWh = socToKwh(config.criticalTargetSoc, profile.capacityKwh);
  }
  if (config.firstStopSoc !== undefined) parameters.minChargeAtFirstChargingStopInkWh = socToKwh(config.firstStopSoc, profile.capacityKwh);
  if (strategy === 'manualFastest') parameters.chargeMarginsInkWh = 0;
  for (const field of efficiencyFields) {
    if (profile[field] !== undefined) parameters[field] = profile[field];
  }
  url.search = new URLSearchParams(parameters);
  url.searchParams.append('extendedRouteRepresentation', 'distance');
  url.searchParams.append('extendedRouteRepresentation', 'consumption');
  for (const option of config.avoid) url.searchParams.append('avoid', option);
  const body = {
    chargingParameters: {
      batteryCurveInterpolation: 'piecewiseLinear',
      batteryCurve: profile.chargingCurve.map(([soc, power]) => ({
        stateOfChargeInkWh: socToKwh(soc, profile.capacityKwh), maxPowerInkW: power,
      })),
      chargingConnectors: profile.connectors,
      chargingTimeOffsetInSec: config.chargingTimeOffsetInSec,
    },
  };
  return { url, body: JSON.stringify(body) };
}

async function readJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new TrafficError('INVALID_JSON');
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxResponseBytes) throw new TrafficError('RESPONSE_TOO_LARGE');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new TrafficError('INVALID_JSON');
  }
}

function cacheExpires(response, now) {
  const cacheControl = response.headers.get('cache-control') ?? '';
  const pragma = response.headers.get('pragma') ?? '';
  const limit = /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl);
  if (!limit || /no-cache|no-store/i.test(cacheControl) || /no-cache/i.test(pragma)) return now;
  const age = Number(response.headers.get('age'));
  return now + Math.max(0, Math.min(60, Number(limit[1]) - (Number.isFinite(age) && age >= 0 ? age : 0))) * 1000;
}

function responseError(response, code, now) {
  const retry = response.headers.get('retry-after');
  const retryAt = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  const httpErrors = {
    401: 'INVALID_API_KEY', 403: 'PRODUCT_ACCESS_DENIED', 408: 'TIMEOUT', 429: 'RATE_OR_QUOTA_LIMIT',
  };
  const routeErrors = { MAP_MATCHING_FAILURE: 'EV_MAP_MATCHING_FAILURE', BAD_INPUT: 'INVALID_EV_REQUEST' };
  const safeCode = httpErrors[response.status] || (Object.hasOwn(routeErrors, code) && routeErrors[code]) || `HTTP_${response.status}`;
  return new TrafficError(safeCode, response.status, Number.isFinite(retryAt) ? retryAt : 0);
}

function safeText(value, key) {
  if (typeof value !== 'string') return null;
  const sanitized = value.replace(/\s+/g, ' ').trim();
  return sanitized.split(key).join('[redacted]').split(encodeURIComponent(key)).join('[redacted]')
    .slice(0, 120) || null;
}

function stationCoordinates(location) {
  const latitude = numberOrNull(location?.coordinate?.latitude);
  const longitude = numberOrNull(location?.coordinate?.longitude);
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return { latitude, longitude };
}

function parseStop(leg, capacity, key) {
  const info = leg.chargingInformationAtEndOfLeg;
  const arrival = numberOrNull(leg.remainingChargeAtArrivalInkWh);
  const target = numberOrNull(info.targetChargeInkWh);
  const seconds = nonnegative(info.chargingTimeInSeconds);
  const connection = info.chargingConnectionInfo;
  const alternatives = Array.isArray(info.chargingConnections) ? info.chargingConnections : [];
  const connections = alternatives.slice(0, 20).map((alternative) => ({
    plugType: safeText(alternative?.plugType, key), facilityType: safeText(alternative?.facilityType, key),
  })).filter((alternative) => alternative.plugType);
  return {
    arrival,
    target,
    seconds,
    detail: {
      name: safeText(info.chargingParkName, key),
      operator: safeText(info.chargingParkOperatorName, key) ?? safeText(info.chargePointOperator?.name, key),
      coordinates: stationCoordinates(info.chargingParkLocation),
      arrivalSoc: boundedSoc(arrival, capacity),
      targetSoc: boundedSoc(target, capacity),
      durationMinutes: minutes(seconds),
      plugType: safeText(connection?.chargingPlugType, key) ?? connections[0]?.plugType ?? null,
      currentType: safeText(connection?.chargingCurrentType, key),
      powerKw: nonnegative(connection?.chargingPowerInkW),
      parkPowerKw: nonnegative(info.chargingParkPowerInkW),
      connections,
    },
  };
}

function parseRoute(route, capacity, key) {
  const { summary, legs } = route ?? {};
  if (!summary || !Array.isArray(legs) || !legs.length || legs.some((leg) => !leg?.summary)) {
    throw new TrafficError('INVALID_EV_RESPONSE');
  }
  const distance = nonnegative(summary.lengthInMeters);
  const totalSeconds = nonnegative(summary.travelTimeInSeconds);
  if (distance === null || totalSeconds === null) throw new TrafficError('INVALID_EV_RESPONSE');
  const stops = [];
  const legSummaries = legs.map((leg) => leg.summary);
  legSummaries.forEach((leg, index) => {
    if (leg.chargingInformationAtEndOfLeg == null) return;
    if (typeof leg.chargingInformationAtEndOfLeg !== 'object' || Array.isArray(leg.chargingInformationAtEndOfLeg)
      || index === legSummaries.length - 1) throw new TrafficError('INVALID_EV_RESPONSE');
    stops.push(parseStop(leg, capacity, key));
  });
  const sumSeconds = stops.every((stop) => stop.seconds !== null) ? stops.reduce((sum, stop) => sum + stop.seconds, 0) : null;
  const chargingSeconds = nonnegative(summary.totalChargingTimeInSeconds) ?? sumSeconds;
  if (chargingSeconds !== null && (chargingSeconds > totalSeconds || (!stops.length && chargingSeconds > 0)
    || (sumSeconds !== null && Math.abs(sumSeconds - chargingSeconds) > stops.length))) {
    throw new TrafficError('INVALID_EV_RESPONSE');
  }
  const remaining = numberOrNull(summary.remainingChargeAtArrivalInkWh);
  const finalLegCharge = numberOrNull(legSummaries.at(-1).remainingChargeAtArrivalInkWh);
  const offsets = Array.isArray(summary.reachableRouteOffsets) ? summary.reachableRouteOffsets : [];
  const reachable = offsets.find((offset) => offset?.chargeMarginInkWh === 0)?.routeOffsetInMeters;
  return {
    distance,
    totalSeconds,
    chargingSeconds,
    drivingSeconds: chargingSeconds === null ? null : totalSeconds - chargingSeconds,
    consumption: numberOrNull(summary.batteryConsumptionInkWh),
    remaining: remaining ?? finalLegCharge,
    reachable: nonnegative(reachable),
    progress: route.progress,
    stops,
    legs,
    legSummaries,
    departure: isoTimestamp(summary.departureTime),
    arrival: isoTimestamp(summary.arrivalTime),
  };
}

function addSeconds(departure, seconds) {
  const date = new Date(Date.parse(departure) + seconds * 1000);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function assignRoute(result, route, profile, fallbackTime) {
  const { capacityKwh } = profile;
  const departure = route.departure ?? fallbackTime;
  const stops = route.stops.map((stop) => stop.detail);
  const description = stops.slice(0, 8).map(({ name, coordinates }, index) => (
    name ?? (coordinates ? `${coordinates.latitude}, ${coordinates.longitude}` : `#${index + 1}`)
  ));
  if (stops.length > description.length) description.push(`+${stops.length - description.length}`);
  return {
    ...result,
    distance_km: route.distance / 1000,
    driving_time_minutes: minutes(route.drivingSeconds),
    charging_time_minutes: minutes(route.chargingSeconds),
    total_time_minutes: minutes(route.totalSeconds),
    energy_consumption_kwh: route.consumption,
    energy_consumption_kwh_100km: route.distance > 0 && route.consumption !== null ? 100000 * (route.consumption / route.distance) : null,
    arrival_soc_percent: boundedSoc(route.remaining, capacityKwh),
    arrival_energy_kwh: route.remaining,
    charging_stops_count: stops.length,
    departure_time: departure,
    estimated_arrival_time: route.arrival ?? addSeconds(departure, route.totalSeconds),
    stops,
    charging_stop_summary: stops.length ? description.join(' → ').slice(0, 512) : null,
  };
}

function validEnergyTrace(route) {
  const { progress } = route;
  if (!Array.isArray(progress) || progress.length < 2 || route.consumption === null) return false;
  const first = progress[0];
  const last = progress.at(-1);
  if (first?.pointIndex !== 0 || first.distanceInMeters !== 0 || first.batteryConsumptionInkWh !== 0
    || last?.distanceInMeters !== route.distance || !Number.isFinite(last.batteryConsumptionInkWh)
    || Math.abs(last.batteryConsumptionInkWh - route.consumption) > 0.1) return false;
  return progress.every((point, index) => index === 0 || (Number.isSafeInteger(point?.pointIndex)
    && point.pointIndex > progress[index - 1].pointIndex && Number.isFinite(point.distanceInMeters)
    && point.distanceInMeters >= progress[index - 1].distanceInMeters && Number.isFinite(point.batteryConsumptionInkWh)));
}

function departureEnergy(progress, reserve, capacity) {
  if (!progress) return null;
  // Work backwards from the destination. A descent can reduce the charge needed
  // before it, but cannot refill a battery beyond capacity for the next climb.
  let required = reserve;
  let impossible = false;
  let peak = 0;
  let lowest = 0;
  for (let i = progress.length - 1; i > 0; i -= 1) {
    const point = progress[i];
    const prior = progress[i - 1];
    required = Math.max(0, required + (point.batteryConsumptionInkWh - prior.batteryConsumptionInkWh));
    if (below(capacity, required)) impossible = true;
    peak = Math.max(peak, point.batteryConsumptionInkWh);
    lowest = Math.min(lowest, point.batteryConsumptionInkWh);
  }
  return {
    required, impossible, peak, lowest,
  };
}

function consistentLegs(route, initial) {
  let start = initial;
  for (const leg of route.legSummaries) {
    const arrival = numberOrNull(leg.remainingChargeAtArrivalInkWh);
    const used = numberOrNull(leg.batteryConsumptionInkWh);
    if (start !== null && arrival !== null && used !== null && Math.abs(start - used - arrival) > 0.1) return false;
    start = leg.chargingInformationAtEndOfLeg
      ? numberOrNull(leg.chargingInformationAtEndOfLeg.targetChargeInkWh) : arrival;
  }
  const last = numberOrNull(route.legSummaries.at(-1).remainingChargeAtArrivalInkWh);
  return last === null || route.remaining === null || Math.abs(last - route.remaining) <= 0.1;
}

function checkRouteProgress(route, initial, capacity) {
  if (!validEnergyTrace(route)) return null;
  const boundaries = [];
  let distance = 0;
  let energySupplied = initial;
  for (const leg of route.legSummaries) {
    if (nonnegative(leg.lengthInMeters) === null) return null;
    distance += leg.lengthInMeters;
    const arrival = numberOrNull(leg.remainingChargeAtArrivalInkWh);
    const expectedConsumption = arrival === null ? null : energySupplied - arrival;
    const added = leg.chargingInformationAtEndOfLeg ? leg.chargingInformationAtEndOfLeg.targetChargeInkWh - arrival : 0;
    boundaries.push({
      distance, added, expectedConsumption, matched: false,
    });
    energySupplied += added;
  }
  // Leg lengths and route offsets are rounded independently to whole metres.
  const toleranceMeters = route.legSummaries.length;
  if (Math.abs(distance - route.distance) > toleranceMeters) return null;
  let index = 0;
  let available = initial;
  let uncertain = false;
  let consistent = true;
  let depleted = false;
  for (const point of route.progress) {
    while (index < boundaries.length && boundaries[index].distance < point.distanceInMeters - toleranceMeters) {
      available += boundaries[index].added;
      index += 1;
    }
    const before = available - point.batteryConsumptionInkWh;
    let after = before;
    for (let nearby = index; nearby < boundaries.length && boundaries[nearby].distance <= point.distanceInMeters + toleranceMeters; nearby += 1) {
      const boundary = boundaries[nearby];
      // Either rounded offset can represent the leg end. Conflicting charge readings cannot establish feasibility.
      if (boundary.expectedConsumption !== null
        && Math.abs(boundary.expectedConsumption - point.batteryConsumptionInkWh) > (nearby + 1) * 0.1) consistent = false;
      boundary.matched = true;
      after += boundary.added;
    }
    if (below(after, 0)) depleted = true;
    if (below(before, 0) || below(capacity, before)) uncertain = true;
  }
  // TomTom can omit progress at a waypoint. Its leg-end arrival supplies the cumulative
  // energy at that location, including on a climb followed by a regenerative descent.
  const missing = boundaries.filter((boundary) => boundary.expectedConsumption !== null && !boundary.matched)
    .map((boundary) => ({ distanceInMeters: boundary.distance, batteryConsumptionInkWh: boundary.expectedConsumption }));
  const progress = missing.length ? [...route.progress, ...missing].sort((a, b) => a.distanceInMeters - b.distanceInMeters) : route.progress;
  let reachable = uncertain ? null : true;
  if (depleted) reachable = false;
  return { consistent, reachable, progress };
}

function planWithoutStops(route, profile, targetSoc) {
  if (route.stops.length || route.chargingSeconds !== 0) throw new TrafficError('INVALID_EV_RESPONSE');
  const { capacityKwh } = profile;
  const current = socToKwh(profile.currentSoc, capacityKwh);
  const reserve = socToKwh(targetSoc + profile.safetyMargin, capacityKwh);
  const interimCharges = route.legSummaries.map((leg) => numberOrNull(leg.remainingChargeAtArrivalInkWh));
  const { remaining } = route;
  const inconsistent = interimCharges.some((value) => value !== null && value > capacityKwh)
    || (remaining !== null && remaining > capacityKwh)
    || (remaining !== null && route.consumption !== null && Math.abs(current - route.consumption - remaining) > 0.1);
  if (inconsistent || !consistentLegs(route, current)) return { departure_estimate_error: 'EV_INCONSISTENT_ENERGY' };
  // With waypoints, the same cumulative trace must also agree with the intermediate arrivals.
  const progressCheck = route.legSummaries.length > 1 ? checkRouteProgress(route, current, capacityKwh) : null;
  if (progressCheck?.consistent === false) return { departure_estimate_error: 'EV_INCONSISTENT_ENERGY' };
  const progress = progressCheck?.progress ?? (validEnergyTrace(route) ? route.progress : null);
  const trace = departureEnergy(progress, reserve, capacityKwh);
  if (trace && current - trace.lowest > capacityKwh + 0.1) return { departure_estimate_error: 'EV_INCONSISTENT_ENERGY' };
  const traceReachable = trace && !below(current, trace.peak);
  const unreachable = (trace && !traceReachable) || (route.reachable !== null && route.reachable < route.distance)
    || interimCharges.some((value) => value !== null && value < 0);
  let required = route.legSummaries.length === 1 || progressCheck?.consistent ? trace?.required ?? null : null;
  // At full charge the provider discards excess regeneration. A smaller
  // starting charge could retain it, so this trace cannot yield its minimum.
  const capped = trace && current - trace.lowest >= capacityKwh - 0.1;
  if (capped) required = null;
  if ((unreachable && trace && !below(current, trace.peak)) || (trace?.impossible && !below(capacityKwh, required))) required = null;
  const belowReserve = remaining !== null && below(remaining, reserve);
  const canDrive = !unreachable && remaining !== null && !belowReserve;
  // A depleted route can recover later through regeneration. The net energy alone cannot then recommend a safe departure.
  if (required !== null && (unreachable || belowReserve) && !below(current, required)) {
    required = null;
  }
  const needsCharge = required !== null && below(current, required);
  const result = {
    no_charge_arrival_energy_kwh: remaining,
    required_departure_soc_percent: required === null ? null : roundUpToTenth(kwhToSoc(required, capacityKwh)),
    additional_charge_kwh: required === null || below(capacityKwh, required) ? null : roundUpToTenth(needsCharge ? required - current : 0),
  };
  if (required === null) result.departure_estimate_error = capped ? 'EV_REGENERATION_CAPPED' : 'EV_INCOMPLETE_ENERGY_TRACE';
  if (canDrive && route.consumption !== null && !trace?.impossible && !needsCharge
    && (trace ? traceReachable : route.reachable === route.distance)) {
    return {
      ...result, additional_charge_kwh: 0, without_charging: true, journey_feasible: true, charging_required: false, calculation_status: 'feasible',
    };
  }
  if (unreachable || belowReserve || needsCharge || trace?.impossible) {
    let status = 'unknown';
    if (trace?.impossible && !capped) status = 'infeasible';
    else if (needsCharge) status = 'needs_departure_charge';
    return {
      ...result, without_charging: false, journey_feasible: false, charging_required: true, calculation_status: status,
    };
  }
  return result;
}

function checkChargingRoute(route, profile, config, targetSoc) {
  const minimum = socToKwh(targetSoc + profile.safetyMargin, profile.capacityKwh);
  const current = socToKwh(profile.currentSoc, profile.capacityKwh);
  if (!consistentLegs(route, current)) return null;
  const missing = route.remaining === null || route.consumption === null || route.chargingSeconds === null;
  if (route.remaining !== null && (below(route.remaining, minimum) || route.remaining > profile.capacityKwh)) return false;
  if (route.legSummaries.some(({ remainingChargeAtArrivalInkWh: value }) => Number.isFinite(value) && (value < 0 || value > profile.capacityKwh))) return false;
  let charged = 0;
  for (const [index, stop] of route.stops.entries()) {
    const reserve = index === 0 ? (config.firstStopSoc ?? 0) : profile.stopSoc;
    if ((stop.arrival !== null && below(stop.arrival, socToKwh(reserve, profile.capacityKwh)))
      || (stop.target !== null && (stop.target < 0 || stop.target > profile.capacityKwh))
      || (stop.target !== null && stop.arrival !== null && (stop.target < stop.arrival || (stop.target > stop.arrival && stop.seconds === 0)))) {
      return false;
    }
    if (stop.arrival !== null && stop.target !== null) charged += stop.target - stop.arrival;
  }
  if (missing || route.stops.some((stop) => stop.arrival === null || stop.target === null || stop.seconds === null)) return null;
  const available = current + charged;
  // Several independently rounded provider energy values contribute to the balance.
  const roundingKwh = (route.stops.length + 1) * 0.1;
  if (Math.abs(available - route.consumption - route.remaining) > roundingKwh) return null;
  const progress = checkRouteProgress(route, current, profile.capacityKwh);
  if (!progress?.consistent) return null;
  return progress.reachable;
}

class EvPlanner {
  constructor(manager, getKey, transport = globalThis.fetch, diagnostic = () => {}) {
    this.manager = manager;
    this.getKey = getKey;
    this.transport = transport;
    this.diagnostic = diagnostic;
  }

  now() {
    return this.manager.now ? this.manager.now() : Date.now();
  }

  async call(config, profile, model, key, strategy, target) {
    const { url, body } = requestData(config, profile, model, key, strategy, target);
    return this.manager.request(product, async (signal) => {
      const started = this.now();
      try {
        const response = await this.transport(url.href, {
          method: 'POST', signal, redirect: 'error', headers: { 'Content-Type': 'application/json' }, body,
        });
        this.diagnostic('http', { product, status: response.status, durationMs: this.now() - started });
        if (!response.ok) {
          let code;
          if (response.status === 400) {
            const error = await readJson(response).catch((reason) => {
              if (reason instanceof TrafficError && reason.code === 'INVALID_JSON') return null;
              throw reason;
            });
            code = error?.detailedError?.code;
            if (code === 'NO_ROUTE_FOUND') return { route: null, expires: this.now() };
          } else {
            await response.body?.cancel();
          }
          throw responseError(response, code, this.now());
        }
        const expires = cacheExpires(response, this.now());
        const data = await readJson(response);
        if (!Array.isArray(data?.routes) || !data.routes.length) throw new TrafficError('INVALID_EV_RESPONSE');
        return { route: parseRoute(data.routes[0], profile.capacityKwh, key), expires };
      } catch (error) {
        // Fetch errors can embed the query string. Carry only our fixed diagnostic codes beyond this boundary.
        if (error instanceof TrafficError) throw error;
        throw new TrafficError(signal?.aborted ? 'TIMEOUT' : 'NETWORK');
      }
    });
  }

  async calculate(rawConfig, rawProfile) {
    const profile = validateProfile(rawProfile);
    const config = validateConfig(rawConfig, profile);
    const suppliedKey = this.getKey();
    if (typeof suppliedKey !== 'string' || !suppliedKey.trim()) throw new TrafficError('API_KEY_REQUIRED');
    const key = suppliedKey.trim();
    const now = this.now();
    const fallbackTime = config.departAt === 'now' ? new Date(now).toISOString() : config.departAt;
    const target = config.targetSoc ?? profile.targetSoc;
    const model = weatherModel(profile, config, now);
    const result = {
      distance_km: null,
      driving_time_minutes: null,
      charging_time_minutes: null,
      total_time_minutes: null,
      energy_consumption_kwh: null,
      energy_consumption_kwh_100km: null,
      current_soc_percent: profile.currentSoc,
      required_departure_soc_percent: null,
      arrival_soc_percent: null,
      target_arrival_soc_percent: target,
      additional_charge_kwh: null,
      arrival_energy_kwh: null,
      no_charge_arrival_energy_kwh: null,
      charging_stops_count: null,
      charging_stop_summary: null,
      departure_time: fallbackTime,
      estimated_arrival_time: null,
      journey_feasible: null,
      charging_required: null,
      without_charging: null,
      calculation_status: 'unknown',
      stops: [],
      weather_status: model.status,
      weather_adjusted: model.adjusted,
      weather_valid_until: model.validUntil,
      _map: null,
    };
    if (below(100, target + profile.safetyMargin)) {
      return {
        ...result, journey_feasible: false, without_charging: false, calculation_status: 'infeasible', cacheSeconds: 0,
      };
    }
    // TomTom requires the destination reserve to be strictly below capacity. Check the exact safety margin locally.
    const providerTarget = target + profile.safetyMargin < 100 ? target + profile.safetyMargin : target;
    const manual = await this.call(config, profile, model, key, 'manualFastest', providerTarget);
    let selectedRoute = manual.route;
    let plan = manual.route ? {
      ...assignRoute(result, manual.route, profile, fallbackTime), ...planWithoutStops(manual.route, profile, target),
    } : {
      ...result, journey_feasible: false, without_charging: false, calculation_status: 'infeasible',
    };
    let { expires } = manual;
    if (config.strategy === 'automaticFastest' && !plan.without_charging) {
      let automatic;
      try {
        automatic = await this.call(config, profile, model, key, 'automaticFastest', providerTarget);
      } catch (error) {
        if (!manual.route || !(error instanceof TrafficError) || error.code === 'STOPPED') throw error;
        return {
          ...plan,
          _map: itineraryMap(manual.route.legs),
          calculation_status: 'automatic_unavailable',
          journey_feasible: null,
          automatic_error: error.code,
          cacheSeconds: 0,
        };
      }
      expires = Math.min(expires, automatic.expires);
      selectedRoute = automatic.route ?? selectedRoute;
      if (automatic.route?.stops.length) {
        const feasible = checkChargingRoute(automatic.route, profile, config, target);
        const resolvedStatus = feasible ? 'charging_planned' : 'infeasible';
        plan = {
          ...assignRoute(plan, automatic.route, profile, fallbackTime),
          journey_feasible: feasible,
          charging_required: true,
          calculation_status: feasible === null ? 'unknown' : resolvedStatus,
        };
      } else if (automatic.route) {
        const autoPlan = planWithoutStops(automatic.route, profile, target);
        plan = { ...assignRoute(result, automatic.route, profile, fallbackTime), ...autoPlan };
        if (autoPlan.without_charging === false && config.criticalTargetSoc !== undefined) {
          const critical = planWithoutStops(automatic.route, { ...profile, safetyMargin: 0 }, config.criticalTargetSoc);
          if (critical.without_charging) plan.calculation_status = 'critical_reserve_only';
        }
      } else if (plan.calculation_status === 'unknown') {
        plan = { ...plan, journey_feasible: false, calculation_status: 'infeasible' };
      }
    }
    return {
      ...plan,
      cacheSeconds: Math.max(0, Math.floor((expires - this.now()) / 1000)),
      _map: itineraryMap(selectedRoute?.legs),
    };
  }
}

module.exports = { EvPlanner };
