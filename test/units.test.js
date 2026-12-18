'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveDistanceUnit, milesZone, kilometersToMiles, metersToMiles, METERS_PER_MILE,
} = require('../lib/units');
const { summary, routeTokens } = require('../lib/summary');

test('distance unit resolves device choice, then app choice, then time zone, then Homey units', () => {
  const zones = { miles: 'Europe/London', km: 'Europe/Prague' };
  for (const device of ['inherit', 'km', 'mi', undefined, 'bogus']) {
    for (const app of ['auto', 'km', 'mi', undefined, 'bogus']) {
      for (const [zoneKind, timezone] of Object.entries(zones)) {
        for (const units of ['metric', 'imperial', undefined]) {
          let expected;
          if (device === 'km' || device === 'mi') expected = device;
          else if (app === 'km' || app === 'mi') expected = app;
          else if (zoneKind === 'miles') expected = 'mi';
          else expected = units === 'imperial' ? 'mi' : 'km';
          assert.equal(resolveDistanceUnit({
            device, app, timezone, units,
          }), expected, JSON.stringify({
            device, app, timezone, units,
          }));
        }
      }
    }
  }
  assert.equal(resolveDistanceUnit(), 'km');
});

test('mile time zones cover the US, UK and Liberia but not metric neighbours', () => {
  for (const zone of ['America/New_York', 'America/Indiana/Knox', 'America/Kentucky/Louisville', 'US/Pacific', 'Pacific/Honolulu',
    'America/Puerto_Rico', 'Europe/London', 'Europe/Isle_of_Man', 'Africa/Monrovia']) {
    assert.equal(milesZone(zone), true, zone);
  }
  for (const zone of ['America/Toronto', 'America/Mexico_City', 'Europe/Dublin', 'Europe/Gibraltar', 'Europe/Prague', 'UTC', '', null, 42]) {
    assert.equal(milesZone(zone), false, String(zone));
  }
});

test('distance conversions use the international mile and preserve missing values', () => {
  assert.equal(METERS_PER_MILE, 1609.344);
  assert.equal(metersToMiles(1609.344), 1);
  assert.ok(Math.abs(kilometersToMiles(100) - 62.137119) < 1e-6);
  assert.equal(kilometersToMiles(null), null);
  assert.equal(metersToMiles(undefined), null);
  assert.equal(kilometersToMiles(Number.NaN), null);
});

test('route summary text follows the unit while tokens always carry both units', () => {
  const snapshot = {
    origin: 'A',
    destination: 'B',
    travelSeconds: 1800,
    trafficDelaySeconds: 120,
    distanceMeters: 16093.44,
    arrivalAt: '2026-01-01T10:00:00.000Z',
    observedAt: Date.now(),
    incidents: [],
    incidentComplete: true,
  };
  assert.match(summary(snapshot, 'en', 'standard'), /16\.09 km/);
  assert.match(summary(snapshot, 'en', 'standard', 'mi'), /10\.00 mi/);
  const km = routeTokens(snapshot, 'en', 'standard');
  const mi = routeTokens(snapshot, 'en', 'standard', { unit: 'mi' });
  for (const tokens of [km, mi]) {
    assert.equal(tokens.distance_km, 16.09344);
    assert.ok(Math.abs(tokens.distance_mi - 10) < 1e-9);
  }
  assert.match(km.traffic_summary, /km/);
  assert.match(mi.traffic_summary, /mi/);
});
