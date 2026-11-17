'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const preferences = require('../lib/preferences');
const TomTomClient = require('../lib/tomtom-client');
const { Routes, normalize, incidentBounds } = require('../lib/routes');
const { routeTokens } = require('../lib/summary');

const route = (seconds, meters, id) => ({
  summary: {
    travelDurationInSeconds: seconds, trafficDelayDurationInSeconds: 10, lengthInMeters: meters, arrivalDateTime: '2026-11-17T08:00:00Z',
  },
  sections: { traffic: [{ eventId: id, iconCategory: 'jam', delayMagnitude: 'minor' }] },
  legs: [{ path: { coordinates: [[16, 49], [16 + seconds / 100000, 49]] } }],
});
const point = { latitude: 49, longitude: 16, label: 'A' };

test('default profile remains fastest combustion with zero alternatives', () => {
  assert.deepEqual(preferences(), { routeType: 'fast', vehicleEngineType: 'combustion', maxPathAlternativeRoutes: 0 });
  assert.throws(() => preferences({ alternative_routes: 6 }), /INVALID/);
  assert.throws(() => preferences({ route_type: 'fastest' }), /INVALID/);
  assert.throws(() => preferences({ vehicle_engine: 'hybrid' }), /INVALID/);
});

test('API request combines profile, electric preference, alternatives and existing avoids', async () => {
  let body;
  const client = new TomTomClient({ request: async (product, operation) => operation(new AbortController().signal) }, () => 'synthetic', async (url, options) => {
    body = JSON.parse(options.body); return new Response(JSON.stringify({ routes: [route(100, 1000, 'main')] }));
  });
  await client.route(point, point, ['tollRoads', 'motorways', 'ferries'], { preferences: { route_type: 'efficient', vehicle_engine: 'electric', alternative_routes: 2 } });
  assert.equal(body.routeType, 'efficient'); assert.equal(body.vehicleEngineType, 'electric');
  assert.equal(body.maxPathAlternativeRoutes, 2); assert.deepEqual(body.avoids, ['tollRoads', 'motorways', 'ferries']);
  assert.deepEqual(body.routePlanningLocations.origin.coordinates, [16, 49]);
});

test('alternatives preserve primary metrics and incident geometry; fewer results are valid', async () => {
  let calls = 0;
  const routes = new Routes({
    route: async () => {
      calls += 1; return { data: { routes: [route(1000, 18542, 'main'), route(900, 19542, 'alt')] }, cacheSeconds: 60 };
    },
  });
  const result = await routes.calculate(point, point, [], { preferences: { alternative_routes: 5 } });
  const tokens = routeTokens(result);
  assert.equal(calls, 1); assert.equal(tokens.distance_km, 18.542);
  assert.equal(tokens.alternative_count, 1); assert.equal(tokens.fastest_alternative_difference_minutes, -100 / 60);
  assert.equal(result.incidents[0].id, 'main');
  assert.notEqual(result.geometryRevision, result.alternatives[0].geometry_revision);
  assert.equal(JSON.parse(tokens.alternatives_json).alternatives[0].distance_km, 19.542);
  await routes.calculate(point, point, [], { preferences: { alternative_routes: 5, route_type: 'short' } });
  assert.equal(calls, 2);
});

test('missing alternative metrics remain null and no-alternative tokens are guarded', () => {
  const result = normalize({ routes: [route(1000, 10000, 'main')] });
  result.origin = 'A'; result.destination = 'B';
  assert.equal(routeTokens(result).has_alternatives, false);
  assert.equal(routeTokens(result).alternative_count, 0);
  assert.throws(() => normalize({ routes: {} }), /INVALID_ROUTE_RESPONSE/);
  const broken = route(1000, 10000, 'main'); broken.sections.traffic = null;
  assert.throws(() => normalize({ routes: [broken] }), /INVALID_TRAFFIC/);
});

test('all custom capability SVG paths exist and use standalone monochrome SVG', () => {
  const root = path.resolve(__dirname, '..');
  for (const file of fs.readdirSync(path.join(root, '.homeycompose/capabilities'))) {
    const capability = JSON.parse(fs.readFileSync(path.join(root, '.homeycompose/capabilities', file)));
    assert.ok(capability.icon, file);
    const svg = fs.readFileSync(path.join(root, capability.icon), 'utf8');
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.doesNotMatch(svg, /<script|<image|href=|url\(/);
    assert.match(svg, /stroke="#000"/);
  }
});

test('bounded enrichment tolerates null records and never adds nearby incidents', async () => {
  let calls = 0;
  const routes = new Routes({
    route: async () => ({ data: { routes: [route(100, 1000, 'TTR1')] }, cacheSeconds: 60 }),
    incidentsInBounds: async () => {
      calls += 1;
      return {
        data: {
          incidents: [null, { properties: { id: 'TTI-model-TTR1', events: [{ description: 'Roadworks' }] } },
            { properties: { id: 'TTI-model-TTR2', events: [{ description: 'Nearby accident' }] } }],
        },
        cacheSeconds: 60,
      };
    },
  });
  const result = await routes.calculate(point, point, [], { details: true });
  assert.equal(calls, 1); assert.equal(result.incidents.length, 1);
  assert.equal(result.incidents[0].description, 'Roadworks');
  assert.equal(result.detailsStatus, 'fresh');
  assert.throws(() => incidentBounds({ legs: [{ path: { coordinates: [[-10, 10], [10, 30]] } }] }), /TOO_LARGE/);
});

test('an unresolved enrichment ID is partial metadata, not an empty route or exception', async () => {
  const routes = new Routes({
    route: async () => ({ data: { routes: [route(100, 1000, 'TTR1')] }, cacheSeconds: 0 }),
    incidentsInBounds: async () => ({ data: { incidents: [null] }, cacheSeconds: 0 }),
  });
  const result = await routes.calculate(point, point, [], { details: true });
  assert.equal(result.incidents.length, 1); assert.equal(result.detailsStatus, 'partial');
});
