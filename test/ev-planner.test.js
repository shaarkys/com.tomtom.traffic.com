'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EvPlanner } = require('../lib/ev-planner');
const { itineraryMap } = require('../lib/ev-geometry');
const {
  validateProfile, validateConfig, validateDeparture, socToKwh, kwhToSoc,
} = require('../lib/ev-model');
const { validateWeather, weatherModel } = require('../lib/ev-weather');

const now = Date.parse('2026-12-01T08:00:00Z');
const key = 'mock-ev-key-123';
const profile = {
  id: 'vehicle-a',
  name: 'Custom EV',
  capacityKwh: 80,
  currentSoc: 60,
  targetSoc: 15,
  stopSoc: 10,
  maxDcKw: 150,
  auxiliaryKw: 0.5,
  safetyMargin: 2,
  consumptionCurve: [[40, 12], [90, 18], [130, 24]],
  chargingCurve: [[0, 50], [20, 150], [60, 100], [100, 10]],
  connectors: [
    { currentType: 'DC', plugTypes: ['Combo_to_IEC_62196_Type_2_Base'] },
    { currentType: 'AC3', plugTypes: ['IEC_62196_Type_2_Outlet'], maxPowerInkW: 11 },
  ],
};
const config = {
  profileId: 'vehicle-a', origin: { latitude: 50, longitude: 14 }, destination: { latitude: 51, longitude: 14 },
};

function manual(consumption = 28, remaining = 20, fields = {}, legs = [{ summary: { remainingChargeAtArrivalInkWh: remaining } }]) {
  return {
    routes: [{
      summary: {
        lengthInMeters: 160000,
        travelTimeInSeconds: 7200,
        totalChargingTimeInSeconds: 0,
        batteryConsumptionInkWh: consumption,
        remainingChargeAtArrivalInkWh: remaining,
        ...fields,
      },
      legs,
      progress: [
        { pointIndex: 0, distanceInMeters: 0, batteryConsumptionInkWh: 0 },
        { pointIndex: 10, distanceInMeters: fields.lengthInMeters ?? 160000, batteryConsumptionInkWh: consumption },
      ],
    }],
  };
}

const chargeInfo = {
  chargingParkName: 'Riverside Charging',
  chargePointOperator: { name: 'Station Network' },
  chargingParkLocation: { coordinate: { latitude: 50.7, longitude: 14.2 } },
  chargingConnectionInfo: {
    chargingCurrentType: 'Direct_Current', chargingPlugType: 'Combo_to_IEC_62196_Type_2_Base', chargingPowerInkW: 120,
  },
  targetChargeInkWh: 64,
  chargingTimeInSeconds: 1800,
};

function automatic(info = chargeInfo, fields = {}, arrival = 8) {
  return {
    routes: [{
      summary: {
        lengthInMeters: 350000,
        travelTimeInSeconds: 16200,
        totalChargingTimeInSeconds: 1800,
        batteryConsumptionInkWh: 64,
        remainingChargeAtArrivalInkWh: 16,
        departureTime: '2026-12-01T09:00:00+01:00',
        arrivalTime: '2026-12-01T13:30:00+01:00',
        ...fields,
      },
      legs: [
        { summary: { lengthInMeters: 150000, remainingChargeAtArrivalInkWh: arrival, chargingInformationAtEndOfLeg: info } },
        { summary: { lengthInMeters: 200000, remainingChargeAtArrivalInkWh: 16 } },
      ],
      progress: [
        { pointIndex: 0, distanceInMeters: 0, batteryConsumptionInkWh: 0 },
        { pointIndex: 100, distanceInMeters: 150000, batteryConsumptionInkWh: 16 },
        { pointIndex: 200, distanceInMeters: 350000, batteryConsumptionInkWh: 64 },
      ],
    }],
  };
}

const directGeometry = [[[14, 50], [14.15, 50.3], [14, 51]]];
const chargingGeometry = [[[14, 50], [14.21, 50.71]], [[14.21, 50.71], [14, 51]]];

function encodedLeg(points, precision = 5) {
  const scale = 10 ** precision;
  let encodedPolyline = '';
  let previous = [0, 0];
  for (const [longitude, latitude] of points) {
    const current = [latitude, longitude].map((value) => Math.round(value * scale));
    for (const [index, value] of current.entries()) {
      const delta = value - previous[index];
      let remaining = delta < 0 ? -2 * delta - 1 : 2 * delta;
      while (remaining >= 32) {
        encodedPolyline += String.fromCharCode(95 + (remaining % 32));
        remaining = Math.floor(remaining / 32);
      }
      encodedPolyline += String.fromCharCode(63 + remaining);
    }
    previous = current;
  }
  return { encodedPolyline, encodedPolylinePrecision: precision };
}

function withGeometry(response, geometry) {
  geometry.forEach((points, index) => Object.assign(response.routes[0].legs[index], encodedLeg(points)));
  return response;
}

function json(body, options) {
  return Response.json(body, options);
}

function fixture(...responses) {
  const calls = [];
  const diagnostics = [];
  const abort = new AbortController();
  const planner = new EvPlanner({
    now: () => now,
    request: async (product, operation, options) => {
      calls.push({ product, options });
      return operation(abort.signal);
    },
  }, () => key, async (url, options) => {
    Object.assign(calls.at(-1), { url: new URL(url), transport: options });
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : json(response);
  }, (...event) => diagnostics.push(event));
  return {
    planner, calls, diagnostics, abort,
  };
}

test('converts usable energy and validates battery capacity, percentages and input types', () => {
  assert.equal(socToKwh(45, 80), 36);
  assert.equal(kwhToSoc(36, 80), 45);
  assert.equal(validateProfile({ ...profile, currentSoc: 0 }).currentSoc, 0);
  for (const capacityKwh of [0, -1, 2001, undefined, '80', NaN]) {
    assert.throws(() => validateProfile({ ...profile, capacityKwh }), /INVALID_EV_PROFILE/);
  }
  for (const currentSoc of [-1, 100.001, undefined]) {
    assert.throws(() => validateProfile({ ...profile, currentSoc }), /INVALID_EV_PROFILE/);
  }
  assert.throws(() => validateProfile({ ...profile, targetSoc: 100 }), /INVALID_EV_TARGET_SOC/);
  assert.throws(() => validateConfig({ ...config, firstStopSoc: 11 }, profile), /INVALID_EV_JOURNEY/);
  assert.throws(() => validateConfig({ ...config, criticalTargetSoc: 16 }, profile), /INVALID_EV_JOURNEY/);
  assert.equal(validateDeparture('2026-12-01T08:02+01:00'), '2026-12-01T07:02:00.000Z');
  assert.throws(() => validateDeparture('2026-02-30T10:00Z'), /INVALID_EV_DEPARTURE/);
  assert.throws(() => validateDeparture('2026-12-01T08:00'), /INVALID_EV_DEPARTURE/);
});

test('validates TomTom charging, consumption and efficiency model constraints', () => {
  for (const chargingCurve of [[[0, 10]], [[5, 10], [10, 20]], [[0, 10], [0, 20]], [[0, 10], [10, 0]], [[0, 10], [10, 151]]]) {
    assert.throws(() => validateProfile({ ...profile, chargingCurve }), /INVALID_EV_CHARGING_CURVE/);
  }
  for (const consumptionCurve of [[], [[30, 0]], [[256, 10]], [[30, 40], [30, 50]], [[10, 1], [20, 5]], [[10, 20], [20, 10]]]) {
    assert.throws(() => validateProfile({ ...profile, consumptionCurve }), /INVALID_EV_CONSUMPTION_CURVE/);
  }
  assert.throws(() => validateProfile({ ...profile, connectors: [profile.connectors[0], profile.connectors[0]] }), /INVALID_EV_CONNECTORS/);
  assert.throws(() => validateProfile({ ...profile, vehicleWeight: 1500, uphillEfficiency: 0.7 }), /INVALID_EV_EFFICIENCY/);
  const normalized = validateProfile({
    ...profile, vehicleWeight: 1500, uphillEfficiency: 0.7, downhillEfficiency: 0.8,
  });
  assert.equal(normalized.connectors[0].maxPowerInkW, 150);
  assert.equal(normalized.uphillEfficiency, 0.7);
});

test('uses the separate Long Distance EV endpoint and documented query/body fields', async () => {
  const { planner, calls } = fixture(manual());
  const result = await planner.calculate({
    ...config,
    strategy: 'manualFastest',
    avoid: ['ferries', 'motorways'],
    criticalTargetSoc: 10,
    firstStopSoc: 5,
    chargingTimeOffsetInSec: 120,
    waypoints: [{ latitude: 50.5, longitude: 14.3 }],
  }, {
    ...profile, vehicleWeight: 1800, accelerationEfficiency: 0.8, decelerationEfficiency: 0.75,
  });
  assert.equal(calls.length, 1);
  const [{ url, product, transport }] = calls;
  assert.equal(product, 'evrouting');
  assert.equal(url.origin, 'https://api.tomtom.com');
  assert.equal(url.pathname, '/routing/1/calculateLongDistanceEVRoute/50.0000000,14.0000000:50.5000000,14.3000000:51.0000000,14.0000000/json');
  assert.equal(url.searchParams.get('key'), key);
  assert.equal(url.searchParams.get('vehicleEngineType'), 'electric');
  assert.equal(url.searchParams.get('constantSpeedConsumptionInkWhPerHundredkm'), '40,12:90,18:130,24');
  assert.equal(url.searchParams.get('currentChargeInkWh'), '48');
  assert.equal(url.searchParams.get('maxChargeInkWh'), '80');
  assert.equal(url.searchParams.get('routeRepresentation'), 'encodedPolyline');
  assert.deepEqual(url.searchParams.getAll('extendedRouteRepresentation'), ['distance', 'consumption']);
  assert.equal(Number(url.searchParams.get('minChargeAtDestinationInkWh')).toFixed(1), '13.6');
  assert.equal(url.searchParams.get('criticalMinChargeAtDestinationInkWh'), '8');
  assert.equal(url.searchParams.get('minChargeAtChargingStopsInkWh'), '8');
  assert.equal(url.searchParams.get('minChargeAtFirstChargingStopInkWh'), '4');
  assert.equal(url.searchParams.get('chargeMarginsInkWh'), '0');
  assert.equal(url.searchParams.get('auxiliaryPowerInkW'), '0.5');
  assert.equal(url.searchParams.get('vehicleWeight'), '1800');
  assert.equal(url.searchParams.get('accelerationEfficiency'), '0.8');
  assert.equal(url.searchParams.get('decelerationEfficiency'), '0.75');
  assert.equal(url.searchParams.get('chargingStopsStrategy'), 'manualFastest');
  assert.deepEqual(url.searchParams.getAll('avoid'), ['ferries', 'motorways']);
  assert.equal(transport.method, 'POST');
  assert.equal(transport.redirect, 'error');
  const body = JSON.parse(transport.body);
  assert.deepEqual(Object.keys(body), ['chargingParameters']);
  assert.equal(body.chargingParameters.batteryCurveInterpolation, 'piecewiseLinear');
  assert.equal(body.chargingParameters.chargingTimeOffsetInSec, 120);
  assert.deepEqual(body.chargingParameters.batteryCurve[1], { stateOfChargeInkWh: 16, maxPowerInkW: 150 });
  assert.equal(result.calculation_status, 'feasible');
});

test('calculates a feasible direct trip and minimum departure with reserve and margin', async () => {
  const { planner, calls } = fixture(withGeometry(manual(), directGeometry));
  const result = await planner.calculate(config, profile);
  assert.equal(calls.length, 1);
  assert.equal(result.distance_km, 160);
  assert.equal(result.driving_time_minutes, 120);
  assert.equal(result.total_time_minutes, 120);
  assert.equal(result.charging_time_minutes, 0);
  assert.equal(result.charging_stops_count, 0);
  assert.equal(result.energy_consumption_kwh, 28);
  assert.equal(result.energy_consumption_kwh_100km, 17.5);
  assert.equal(result.arrival_soc_percent, 25);
  assert.equal(result.required_departure_soc_percent, 52);
  assert.equal(result.additional_charge_kwh, 0);
  assert.equal(result.without_charging, true);
  assert.equal(result.journey_feasible, true);
  assert.equal(result.charging_required, false);
  assert.deepEqual(result._map.geometry, directGeometry);
  assert.deepEqual(result._map.chargingLegs, []);
});

test('reports additional home charging and a signed shortfall when the current battery would be depleted', async () => {
  const { planner } = fixture(manual(28, -4));
  const result = await planner.calculate({ ...config, strategy: 'manualFastest' }, { ...profile, currentSoc: 30 });
  assert.equal(result.required_departure_soc_percent, 52);
  assert.equal(Number(result.additional_charge_kwh.toFixed(1)), 17.6);
  assert.equal(result.arrival_soc_percent, null);
  assert.equal(result.arrival_energy_kwh, -4);
  assert.equal(result.without_charging, false);
  assert.equal(result.calculation_status, 'needs_departure_charge');
});

test('rounds recommendations upward while comparing the actual modeled charge', async () => {
  const { planner } = fixture(manual(28.04, 13.59));
  const result = await planner.calculate({ ...config, strategy: 'manualFastest' }, { ...profile, currentSoc: 52.0375 });
  assert.equal(result.required_departure_soc_percent, 52.1);
  assert.equal(result.additional_charge_kwh, 0.1);
  assert.equal(result.journey_feasible, false);
});

test('does not infer feasibility or a departure requirement from missing energy or contradicted reachability', async () => {
  const { planner } = fixture(manual(null));
  const missing = await planner.calculate({ ...config, strategy: 'manualFastest' }, profile);
  assert.equal(missing.calculation_status, 'unknown');
  assert.equal(missing.journey_feasible, null);
  assert.equal(missing.required_departure_soc_percent, null);
  assert.equal(missing.energy_consumption_kwh, null);
  const { planner: routeWithDepletion } = fixture(manual(-10, 58, {
    reachableRouteOffsets: [{ chargeMarginInkWh: 0, routeOffsetInMeters: 90000 }],
  }));
  const contradicted = await routeWithDepletion.calculate({ ...config, strategy: 'manualFastest' }, profile);
  assert.equal(contradicted.journey_feasible, false);
  assert.equal(contradicted.without_charging, false);
  assert.equal(contradicted.required_departure_soc_percent, null);
  assert.equal(contradicted.energy_consumption_kwh, -10);
});

test('plans public charging without using charged-route consumption for the departure recommendation', async () => {
  const { planner, calls } = fixture(withGeometry(manual(100, -76), directGeometry), withGeometry(automatic(), chargingGeometry));
  const result = await planner.calculate(config, { ...profile, currentSoc: 30 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get('chargingStopsStrategy'), 'automaticFastest');
  assert.equal(calls[1].url.searchParams.has('chargeMarginsInkWh'), false);
  assert.equal(result.calculation_status, 'charging_planned');
  assert.equal(result.journey_feasible, true);
  assert.equal(result.without_charging, false);
  assert.equal(result.charging_required, true);
  assert.equal(result.charging_stops_count, 1);
  assert.equal(result.total_time_minutes, 270);
  assert.equal(result.charging_time_minutes, 30);
  assert.equal(result.driving_time_minutes, 240);
  assert.equal(result.estimated_arrival_time, '2026-12-01T12:30:00.000Z');
  assert.equal(result.required_departure_soc_percent, 142);
  assert.equal(result.additional_charge_kwh, null);
  assert.equal(result.arrival_soc_percent, 20);
  assert.equal(result.no_charge_arrival_energy_kwh, -76);
  assert.equal(result.charging_stop_summary, 'Riverside Charging');
  assert.deepEqual(result._map.geometry, chargingGeometry);
  assert.deepEqual(result._map.chargingLegs, [0]);
  assert.deepEqual(result.stops[0], {
    name: 'Riverside Charging',
    operator: 'Station Network',
    coordinates: { latitude: 50.7, longitude: 14.2 },
    arrivalSoc: 10,
    targetSoc: 80,
    durationMinutes: 30,
    plugType: 'Combo_to_IEC_62196_Type_2_Base',
    currentType: 'Direct_Current',
    powerKw: 120,
    parkPowerKw: null,
    connections: [],
  });
});

test('the minimum includes peak climbing demand even when a later descent recovers energy', async () => {
  const car = {
    ...profile, capacityKwh: 50, currentSoc: 40, safetyMargin: 0,
  };
  const journey = { ...config, targetSoc: 10, strategy: 'manualFastest' };
  const response = manual(22, -2, { reachableRouteOffsets: [{ chargeMarginInkWh: 0, routeOffsetInMeters: 70000 }] });
  response.routes[0].progress.splice(1, 0, { pointIndex: 5, distanceInMeters: 90000, batteryConsumptionInkWh: 30 });
  const result = await fixture(response).planner.calculate(journey, car);
  assert.equal(result.required_departure_soc_percent, 60);
  assert.equal(result.additional_charge_kwh, 10);
  delete response.routes[0].progress;
  const unknown = await fixture(response).planner.calculate(journey, car);
  assert.equal(unknown.required_departure_soc_percent, null);
  assert.equal(unknown.without_charging, false);
});

test('a descent before a climb cannot store more than the usable capacity', async () => {
  const response = manual(15, -10);
  response.routes[0].progress.splice(1, 0, { pointIndex: 5, distanceInMeters: 90000, batteryConsumptionInkWh: -70 });
  const result = await fixture(response).planner.calculate({ ...config, strategy: 'manualFastest' }, { ...profile, currentSoc: 6.25 });
  assert.equal(result.journey_feasible, false);
  assert.equal(result.calculation_status, 'infeasible');
  assert.equal(result.required_departure_soc_percent, null);
});

test('a successful automatic critical-reserve fallback retains the selected itinerary and its actual arrival', async () => {
  const fallbackGeometry = [[[14, 50], [14.02, 50.4], [14, 51]]];
  const first = withGeometry(manual(22, 3), directGeometry);
  const fallback = withGeometry(manual(21, 4, { lengthInMeters: 140000 }), fallbackGeometry);
  const result = await fixture(first, fallback).planner.calculate({ ...config, targetSoc: 10, criticalTargetSoc: 5 }, {
    ...profile, capacityKwh: 50, currentSoc: 50, safetyMargin: 0,
  });
  assert.equal(result.calculation_status, 'critical_reserve_only');
  assert.equal(result.arrival_soc_percent, 8);
  assert.equal(result.distance_km, 140);
  assert.equal(result.target_arrival_soc_percent, 10);
  assert.equal(result.journey_feasible, false);
  assert.deepEqual(result._map.geometry, fallbackGeometry);
});

test('a full battery can hide regenerative energy, leaving the minimum unknown while the trip remains reachable', async () => {
  for (const [currentSoc, lowestConsumption] of [[100, 0], [90, -5]]) {
    const start = currentSoc / 2;
    const response = manual(14, start - 14, { reachableRouteOffsets: [{ chargeMarginInkWh: 0, routeOffsetInMeters: 160000 }] });
    response.routes[0].progress.splice(1, 0, { pointIndex: 3, distanceInMeters: 20000, batteryConsumptionInkWh: lowestConsumption });
    const result = await fixture(response).planner.calculate({ ...config, strategy: 'manualFastest', targetSoc: 20 }, {
      ...profile, capacityKwh: 50, currentSoc, safetyMargin: 0,
    });
    assert.equal(result.required_departure_soc_percent, null);
    assert.equal(result.departure_estimate_error, 'EV_REGENERATION_CAPPED');
    assert.equal(result.journey_feasible, true);
    assert.equal(result.charging_required, false);
  }
});

test('contradictory leg-level energy or destination reports cannot establish charging-route feasibility', async () => {
  const broken = automatic();
  broken.routes[0].legs[0].summary.batteryConsumptionInkWh = 50;
  broken.routes[0].legs[1].summary.batteryConsumptionInkWh = 14;
  const finalMismatch = automatic();
  finalMismatch.routes[0].legs[1].summary.remainingChargeAtArrivalInkWh = 0;
  for (const response of [broken, finalMismatch]) {
    const result = await fixture(manual(100, -76), response).planner.calculate(config, { ...profile, currentSoc: 30 });
    assert.equal(result.journey_feasible, null);
    assert.equal(result.calculation_status, 'unknown');
  }
});

test('a no-stop departure recommendation accounts for the reported arrival at an intermediate waypoint', async () => {
  for (const consumption of [24, 43, null]) {
    const route = manual(28, 20, {}, [
      { summary: { lengthInMeters: 80000, remainingChargeAtArrivalInkWh: 5, batteryConsumptionInkWh: 43 } },
      { summary: { lengthInMeters: 80000, remainingChargeAtArrivalInkWh: 20, batteryConsumptionInkWh: -15 } },
    ]);
    if (consumption !== null) route.routes[0].progress.splice(1, 0, { pointIndex: 5, distanceInMeters: 80000, batteryConsumptionInkWh: consumption });
    const result = await fixture(route).planner.calculate({ ...config, strategy: 'manualFastest' }, profile);
    assert.equal(result.required_departure_soc_percent, consumption === 24 ? null : 53.8);
    assert.equal(result.journey_feasible, consumption === 24 ? null : true);
  }
});

test('a valid 400 km charging itinerary can omit its charger from the progress samples', async () => {
  const trip = automatic();
  const route = trip.routes[0];
  route.summary.lengthInMeters = 400000;
  Object.assign(route.legs[0].summary, { lengthInMeters: 100000, batteryConsumptionInkWh: 16 });
  Object.assign(route.legs[1].summary, { lengthInMeters: 300000, batteryConsumptionInkWh: 48 });
  route.progress[2].distanceInMeters = 400000;
  route.progress.splice(1, 1);
  const result = await fixture(manual(100, -76), trip).planner.calculate({ ...config, firstStopSoc: 10 }, { ...profile, currentSoc: 30 });
  assert.equal(result.calculation_status, 'charging_planned');
  assert.equal(result.journey_feasible, true);
  assert.equal(result.arrival_soc_percent, 20);
});

test('charging reserve stays unknown when progress at the charger contradicts its reported arrival', async () => {
  for (const distanceInMeters of [149999, 150000, 150001]) {
    for (const consumption of [16, 20]) {
      const trip = automatic();
      trip.routes[0].legs[0].summary.batteryConsumptionInkWh = 16;
      Object.assign(trip.routes[0].progress[1], { distanceInMeters, batteryConsumptionInkWh: consumption });
      const result = await fixture(manual(100, -76), trip).planner.calculate({ ...config, firstStopSoc: 10 }, { ...profile, currentSoc: 30 });
      assert.equal(result.journey_feasible, consumption === 16 ? true : null);
      assert.equal(result.calculation_status, consumption === 16 ? 'charging_planned' : 'unknown');
    }
  }
});

test('a nonnegative arrival cannot hide depletion before or after a public charger', async () => {
  for (const point of [
    { pointIndex: 50, distanceInMeters: 75000, batteryConsumptionInkWh: 26 },
    { pointIndex: 150, distanceInMeters: 250000, batteryConsumptionInkWh: 85 },
  ]) {
    const trip = automatic();
    trip.routes[0].progress.push(point);
    trip.routes[0].progress.sort((a, b) => a.pointIndex - b.pointIndex);
    const result = await fixture(manual(100, -76), trip).planner.calculate(config, { ...profile, currentSoc: 30 });
    assert.equal(result.calculation_status, 'infeasible');
    assert.equal(result.journey_feasible, false);
  }
});

test('a full-distance offset cannot override a measured mid-route deficit followed by a capped descent', async () => {
  const trip = manual(15, 15, { reachableRouteOffsets: [{ chargeMarginInkWh: 0, routeOffsetInMeters: 160000 }] });
  trip.routes[0].progress.splice(1, 0,
    { pointIndex: 3, distanceInMeters: 50000, batteryConsumptionInkWh: 35 },
    { pointIndex: 7, distanceInMeters: 80000, batteryConsumptionInkWh: -30 });
  const result = await fixture(trip).planner.calculate({ ...config, strategy: 'manualFastest' }, {
    ...profile, capacityKwh: 60, currentSoc: 50, safetyMargin: 0,
  });
  assert.equal(result.journey_feasible, false);
  assert.equal(result.required_departure_soc_percent, null);
});

test('a failed charging-stop search retains the valid no-stop recommendation and a safe error', async () => {
  const { planner } = fixture(withGeometry(manual(28, -4), directGeometry), new Response(key, { status: 429 }));
  const result = await planner.calculate(config, { ...profile, currentSoc: 30 });
  assert.equal(result.required_departure_soc_percent, 52);
  assert.equal(result.calculation_status, 'automatic_unavailable');
  assert.equal(result.automatic_error, 'RATE_OR_QUOTA_LIMIT');
  assert.equal(result.journey_feasible, null);
  assert.equal(result.cacheSeconds, 0);
  assert.deepEqual(result._map.geometry, directGeometry);
  assert.equal(JSON.stringify(result).includes(key), false);
});

test('missing or invalid geometry leaves the selected itinerary and its figures intact', async () => {
  const baseline = await fixture(manual(100, -76), automatic()).planner.calculate(config, { ...profile, currentSoc: 30 });
  assert.equal(baseline._map, null);
  const malformedLegs = [
    {},
    { encodedPolyline: '?/', encodedPolylinePrecision: 5 },
    { encodedPolyline: '?_', encodedPolylinePrecision: 5 },
    { encodedPolyline: '~~~~~~~?', encodedPolylinePrecision: 5 },
    { encodedPolyline: '????', encodedPolylinePrecision: 6 },
    encodedLeg([[14.21, 50.71], [181, 51]]),
    encodedLeg([[14.21, 50.71], [14, 86]]),
    { encodedPolyline: '??'.repeat(200001), encodedPolylinePrecision: 5 },
  ];
  for (const malformed of malformedLegs) {
    const response = withGeometry(automatic(), chargingGeometry.slice(0, 1));
    Object.assign(response.routes[0].legs[1], malformed);
    const { planner, calls } = fixture(withGeometry(manual(100, -76), directGeometry), response);
    const result = await planner.calculate(config, { ...profile, currentSoc: 30 });
    assert.equal(calls.length, 2);
    assert.deepEqual(result, baseline);
  }
});

test('uses leg precision and gives charging markers their own stable map revision', () => {
  const highPrecision = [[-120.2111111, 38.5000001], [-120.9500001, 40.7123456]];
  const standardPrecision = [[-120.95, 40.71235], [-121, 41]];
  const legs = [
    { summary: {}, ...encodedLeg(highPrecision, 7) },
    { summary: {}, ...encodedLeg(standardPrecision) },
    // Google’s published precision-5 example, independent of the fixture encoder.
    { summary: {}, encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@', encodedPolylinePrecision: 5 },
  ];
  const direct = itineraryMap(legs);
  assert.deepEqual(direct.geometry, [highPrecision, standardPrecision, [[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]]]);
  assert.deepEqual(direct, itineraryMap(legs));
  assert.match(direct.geometryRevision, /^[a-f\d]{64}$/);
  legs[1].summary.chargingInformationAtEndOfLeg = chargeInfo;
  const charging = itineraryMap(legs);
  assert.deepEqual(charging.chargingLegs, [1]);
  assert.equal(charging.geometryRevision, direct.geometryRevision);
  assert.notEqual(charging.mapRevision, direct.mapRevision);
});

test('samples long geometry deterministically and keeps each leg endpoint', () => {
  const first = Array.from({ length: 55001 }, (_, index) => [14, (5000000 + index) / 100000]);
  const second = Array.from({ length: 50001 }, (_, index) => [14, (5055000 + index) / 100000]);
  const legs = [
    { ...encodedLeg(first), summary: { chargingInformationAtEndOfLeg: chargeInfo } },
    { ...encodedLeg(second), summary: {} },
  ];
  const result = itineraryMap(legs);
  const [firstLeg, secondLeg] = result.geometry;
  assert.ok(firstLeg.length > 2 && secondLeg.length > 2 && firstLeg.length + secondLeg.length <= 4096);
  assert.deepEqual(result.chargingLegs, [0]);
  assert.deepEqual([firstLeg[0], firstLeg.at(-1), secondLeg[0], secondLeg.at(-1)], [first[0], first.at(-1), second[0], second.at(-1)]);
  assert.deepEqual(result, itineraryMap(legs));
});

test('keeps compatible connection alternatives when no preferred connector is supplied', async () => {
  const compatible = [
    { plugType: 'IEC_62196_Type_2_Outlet', facilityType: 'Charge_380_to_480V_3_Phase_at_16A' },
    { plugType: 'Combo_to_IEC_62196_Type_2_Base', facilityType: 'Charge_Direct_Current_above_50kW' },
  ];
  const { planner } = fixture(manual(100, -76), automatic({ ...chargeInfo, chargingConnectionInfo: undefined, chargingConnections: compatible }));
  const result = await planner.calculate(config, { ...profile, currentSoc: 30 });
  assert.deepEqual(result.stops[0].connections, compatible);
  assert.equal(result.stops[0].plugType, compatible[0].plugType);
});

test('rejects an unreachable charger, contradictory energy accounts and missing auto-route energy', async () => {
  for (const response of [automatic(chargeInfo, {}, -1), automatic({ ...chargeInfo, targetChargeInkWh: 90 })]) {
    const { planner } = fixture(manual(100, -76), response);
    const result = await planner.calculate(config, { ...profile, currentSoc: 30 });
    assert.equal(result.journey_feasible, false);
    assert.equal(result.calculation_status, 'infeasible');
  }
  const { planner } = fixture(manual(100, -76), automatic(chargeInfo, { batteryConsumptionInkWh: undefined }));
  assert.equal((await planner.calculate(config, { ...profile, currentSoc: 30 })).journey_feasible, null);
  const unbalanced = fixture(manual(100, -76), automatic(chargeInfo, { batteryConsumptionInkWh: 85 }));
  assert.equal((await unbalanced.planner.calculate(config, { ...profile, currentSoc: 30 })).calculation_status, 'unknown');
});

test('separates explicit provider no-route from API failures and bounds an impossible reserve', async () => {
  const noRoute = () => json({ detailedError: { code: 'NO_ROUTE_FOUND', message: `Contains secret ${key}` } }, { status: 400 });
  const { planner, calls } = fixture(noRoute(), noRoute());
  const result = await planner.calculate(config, profile);
  assert.equal(result.calculation_status, 'infeasible');
  assert.equal(result.journey_feasible, false);
  assert.equal(result.charging_stops_count, null);
  assert.equal(result._map, null);
  assert.equal(calls.length, 2);
  const impossible = await planner.calculate({ ...config, targetSoc: 99 }, profile);
  assert.equal(impossible.calculation_status, 'infeasible');
  assert.equal(calls.length, 2);
});

test('applies opt-in weather corrections with direction, incremental heating and bounded scale', () => {
  const calibrated = validateProfile({
    ...profile, rainPercentPerMmH: 2, headwindPercentPerKmh: 1, heatingKwPerDegree: 0.2,
  });
  const weather = {
    temperatureC: 8, rainMmH: 2, windKmh: 20, windDegrees: 0, correctionPercent: 5,
  };
  const adjusted = weatherModel(calibrated, validateConfig({ ...config, weatherMode: 'manual', weather }), now);
  assert.equal(adjusted.status, 'manual');
  assert.equal(adjusted.adjusted, true);
  assert.equal(adjusted.auxiliaryKw, 2.5);
  assert.equal(adjusted.consumptionCurve[0][1], 12 * 1.29);
  const tailwind = validateConfig({ ...config, weatherMode: 'manual', weather: { ...weather, hvacKw: 0, windDegrees: 180 } });
  assert.equal(weatherModel(calibrated, tailwind, now).auxiliaryKw, 0.5);
  assert.equal(weatherModel(calibrated, tailwind, now).consumptionCurve[0][1], 12 * 1.09);
  const bounded = validateConfig({ ...config, weatherMode: 'manual', weather: { ...weather, rainMmH: 300 } });
  assert.equal(weatherModel(calibrated, bounded, now).consumptionCurve[0][1], 12 * 1.75);
  assert.throws(() => validateWeather({ hvacKw: 16 }), /INVALID_EV_WEATHER/);
  assert.throws(() => validateWeather({ correctionPercent: -31 }), /INVALID_EV_WEATHER/);
});

test('falls back for missing and expired external weather and never applies a present observation to a future departure', async () => {
  const weather = { hvacKw: 2, validFrom: '2026-12-01T07:00Z', validUntil: '2026-12-01T09:00Z' };
  const { planner, calls } = fixture(manual(), manual(), manual());
  const external = { ...config, weatherMode: 'external', weather };
  const current = await planner.calculate(external, profile);
  assert.equal(current.weather_status, 'external');
  assert.equal(current.weather_adjusted, true);
  assert.equal(current.weather_valid_until, '2026-12-01T09:00:00.000Z');
  assert.equal(calls[0].url.searchParams.get('auxiliaryPowerInkW'), '2.5');
  const future = await planner.calculate({ ...external, departAt: '2026-12-02T08:00Z' }, profile);
  assert.equal(future.weather_status, 'stale');
  assert.equal(future.weather_adjusted, false);
  assert.equal(calls[1].url.searchParams.get('auxiliaryPowerInkW'), '0.5');
  const missing = await planner.calculate({ ...external, weather: { hvacKw: 2 } }, profile);
  assert.equal(missing.weather_status, 'missing');
  assert.equal(calls[2].url.searchParams.get('auxiliaryPowerInkW'), '0.5');
});

test('honors cache freshness headers and uses the more restrictive response policy', async () => {
  const { planner } = fixture(json(manual(), { headers: { 'Cache-Control': 'private, max-age=45', Age: '5' } }));
  assert.equal((await planner.calculate(config, profile)).cacheSeconds, 40);
  const fromProvider = fixture(
    json(manual(100, -76), { headers: { 'Cache-Control': 'max-age=120' } }),
    json(automatic(), { headers: { 'Cache-Control': 'max-age=30', Pragma: 'no-cache' } }),
  );
  assert.equal((await fromProvider.planner.calculate(config, { ...profile, currentSoc: 30 })).cacheSeconds, 0);
});

test('maps auth, quota, timeout and malformed responses without leaking the query-string key', async () => {
  for (const [status, code] of [[401, 'INVALID_API_KEY'], [403, 'PRODUCT_ACCESS_DENIED'], [408, 'TIMEOUT'], [429, 'RATE_OR_QUOTA_LIMIT']]) {
    const { planner, diagnostics } = fixture(new Response(`Provider response ${key}`, { status, headers: { 'Retry-After': '30' } }));
    await assert.rejects(planner.calculate(config, profile), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.retryAt, now + 30000);
      assert.equal(error.message.includes(key), false);
      return true;
    });
    assert.equal(JSON.stringify(diagnostics).includes(key), false);
  }
  const { planner, abort } = fixture(new Error(`https://api.tomtom.com/?key=${key}`));
  abort.abort();
  await assert.rejects(planner.calculate(config, profile), /TIMEOUT/);
  await assert.rejects(fixture(new Response('{')).planner.calculate(config, profile), /INVALID_JSON/);
  await assert.rejects(fixture({ routes: [] }).planner.calculate(config, profile), /INVALID_EV_RESPONSE/);
  const withoutLeak = fixture(manual(100, -76), automatic({ ...chargeInfo, chargingParkName: key }));
  assert.equal(JSON.stringify(await withoutLeak.planner.calculate(config, { ...profile, currentSoc: 30 })).includes(key), false);
});
