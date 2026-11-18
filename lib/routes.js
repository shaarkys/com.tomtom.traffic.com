'use strict';

const { createHash } = require('node:crypto');
const TrafficError = require('./errors');
const preferences = require('./preferences');

const CATEGORIES = {
  accident: 'accident',
  jam: 'congestion',
  roadClosed: 'road_closure',
  laneClosed: 'lane_closure',
  roadWorks: 'roadworks',
  brokenDownVehicle: 'breakdown',
  dangerousConditions: 'dangerous_conditions',
  flooding: 'flooding',
  fog: 'weather',
  ice: 'weather',
  rain: 'weather',
  wind: 'weather',
};

function incidentBounds(route) {
  const points = (route.legs || []).flatMap((leg) => leg.path?.coordinates || []);
  if (!points.length || points.some((p) => p.length !== 2 || !p.every(Number.isFinite))) throw new TrafficError('INCIDENT_GEOMETRY_UNAVAILABLE');
  let west = 180; let east = -180; let south = 90; let north = -90;
  for (const [lon, lat] of points) {
    west = Math.min(west, lon); east = Math.max(east, lon); south = Math.min(south, lat); north = Math.max(north, lat);
  }
  const bounds = [Math.max(-180, west - 0.0001), Math.max(-90, south - 0.0001), Math.min(180, east + 0.0001), Math.min(90, north + 0.0001)];
  // Conservative area upper bound; never silently subdivide into extra paid calls.
  if ((bounds[2] - bounds[0]) * (bounds[3] - bounds[1]) * 111.32 ** 2 > 10000 || east - west > 180) throw new TrafficError('INCIDENT_AREA_TOO_LARGE');
  return bounds;
}

function normalize(data, now = Date.now()) {
  if (!Array.isArray(data?.routes)) throw new TrafficError('INVALID_ROUTE_RESPONSE');
  const route = data?.routes?.[0];
  if (!route?.summary) throw new TrafficError('NO_ROUTE');
  const s = route.summary;
  const number = (n) => (Number.isFinite(n) && n >= 0 ? n : null);
  const traffic = route.sections?.traffic;
  if (route.sections !== undefined && (!route.sections || typeof route.sections !== 'object' || Array.isArray(route.sections))) throw new TrafficError('INVALID_TRAFFIC_SECTIONS');
  if (traffic !== undefined && !Array.isArray(traffic)) throw new TrafficError('INVALID_TRAFFIC_SECTIONS');
  const incidents = new Map();
  const geometry = route.legs?.map((leg) => leg.path?.coordinates || []);
  const pathLength = geometry?.reduce((count, leg) => count + leg.length, 0) || 0;
  const overlays = new Map();
  (traffic || []).forEach((section) => {
    if (!section || typeof section !== 'object') throw new TrafficError('INVALID_TRAFFIC_SECTION');
    const id = typeof section.eventId === 'string' ? section.eventId : null;
    const key = id || `anonymous:${incidents.size}`;
    const { startPathIndex: start, endPathIndex: end } = section;
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end < pathLength) {
      let kind = section.iconCategory === 'roadWorks' ? 'works' : 'incident';
      if (section.iconCategory === 'jam') kind = section.delayMagnitude === 'major' ? 'severeJam' : 'jam';
      // Keep each affected stretch even when multiple sections share one event ID.
      overlays.set(JSON.stringify([start, end, kind]), { start, end, kind });
    }
    incidents.set(key, {
      id,
      category: CATEGORIES[section.iconCategory] || 'unknown',
      severity: ['minor', 'moderate', 'major'].includes(section.delayMagnitude) ? section.delayMagnitude : 'unknown',
      relevance: 'confirmed_on_route',
      description: '',
      observedAt: now,
    });
  });
  const geometryRevision = geometry ? createHash('sha256').update(JSON.stringify(geometry)).digest('hex') : null;
  const mapSections = [...overlays.values()].sort((a, b) => a.start - b.start || a.end - b.end || a.kind.localeCompare(b.kind));
  const mapRevision = mapSections.length
    ? createHash('sha256').update(JSON.stringify([geometryRevision, mapSections])).digest('hex')
    : geometryRevision;
  return {
    observedAt: now,
    travelSeconds: number(s.travelDurationInSeconds),
    trafficDelaySeconds: number(s.trafficDelayDurationInSeconds),
    distanceMeters: number(s.lengthInMeters),
    arrivalAt: Number.isFinite(Date.parse(s.arrivalDateTime)) ? s.arrivalDateTime : null,
    incidents: [...incidents.values()],
    incidentIdentityComplete: [...incidents.values()].every((incident) => incident.id !== null),
    // The client explicitly selects sections.traffic. Orbis omits inapplicable fields,
    // including an empty traffic section list (verified with live positive/negative controls).
    incidentComplete: Array.isArray(traffic) || [s.travelDurationInSeconds, s.trafficDelayDurationInSeconds, s.lengthInMeters].every((n) => Number.isFinite(n) && n >= 0),
    geometryRevision,
    mapRevision,
    mapSections,
    geometry: geometry || null,
    detailsStatus: 'disabled',
  };
}

class Routes {
  constructor(client, now = Date.now) {
    this.client = client; this.now = now; this.inflight = new Map(); this.cache = new Map();
  }

  async calculate(origin, destination, avoids = [], options = {}) {
    const selected = preferences(options.preferences);
    const key = JSON.stringify([origin.latitude, origin.longitude, destination.latitude, destination.longitude, [...avoids].sort(), options.details, options.language, selected]);
    const cached = this.cache.get(key);
    let promise;
    let isCached = false;
    if (!options.force && cached && cached.expires > this.now()) {
      promise = Promise.resolve(cached.value);
      isCached = true;
    } else {
      promise = this.inflight.get(key);
      if (!promise) {
        promise = this.fetch(origin, destination, avoids, options).then(({ snapshot, cacheSeconds }) => {
          if (cacheSeconds > 0) {
            this.cache.delete(key);
            this.cache.set(key, { expires: this.now() + cacheSeconds * 1000, value: snapshot });
            while (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value);
          }
          return snapshot;
        });
        this.inflight.set(key, promise);
        promise.finally(() => this.inflight.delete(key)).catch(() => {});
      }
    }
    // Give every consumer its own result; labels never leak between shared queries.
    const snapshot = structuredClone(await promise);
    return {
      ...snapshot, origin: origin.label, destination: destination.label, isCached,
    };
  }

  async fetch(origin, destination, avoids, options) {
    const response = await this.client.route(origin, destination, avoids, options);
    const snapshot = normalize(response.data, this.now());
    snapshot.alternatives = response.data.routes.slice(1, 6).map((route, index) => {
      const parsed = normalize({ routes: [route] }, snapshot.observedAt);
      return {
        index: index + 1,
        travel_time_minutes: parsed.travelSeconds === null ? null : parsed.travelSeconds / 60,
        traffic_delay_minutes: parsed.trafficDelaySeconds === null ? null : parsed.trafficDelaySeconds / 60,
        distance_km: parsed.distanceMeters === null ? null : parsed.distanceMeters / 1000,
        difference_minutes: parsed.travelSeconds === null || snapshot.travelSeconds === null ? null : (parsed.travelSeconds - snapshot.travelSeconds) / 60,
        geometry_revision: parsed.geometryRevision,
        incident_count: parsed.incidentComplete ? parsed.incidents.length : null,
      };
    });
    if (options.details && snapshot.incidents.some((i) => i.id)) {
      try {
        // Orbis lookup requires full model-prefixed IDs; routing returns short IDs.
        // One bounded area query obtains the full records, then exact event-ID suffixes
        // enrich only events already confirmed by routing. Nearby events are never added.
        const details = await this.client.incidentsInBounds(incidentBounds(response.data.routes[0]), options);
        response.cacheSeconds = Math.min(response.cacheSeconds, details.cacheSeconds);
        if (!Array.isArray(details.data.incidents)) throw new TrafficError('INVALID_INCIDENT_RESPONSE');
        // Details can return a model-prefixed id for a short routing id. Match only a unique exact suffix.
        snapshot.incidents.forEach((incident) => {
          if (!incident.id) return;
          const matches = details.data.incidents.filter((i) => i?.properties?.id === incident.id || i?.properties?.id?.endsWith(`-${incident.id}`));
          if (matches.length === 1) incident.description = String(matches[0].properties.events?.[0]?.description || '').slice(0, 500);
        });
        snapshot.detailsStatus = snapshot.incidents.every((i) => i.description) ? 'fresh' : 'partial';
        snapshot.detailsObservedAt = this.now();
      } catch (error) {
        snapshot.detailsStatus = 'unavailable';
        snapshot.detailsError = error instanceof TrafficError ? error.code : 'DETAILS_FAILED';
      }
    }
    return { snapshot, cacheSeconds: response.cacheSeconds };
  }
}

module.exports = {
  Routes, normalize, CATEGORIES, incidentBounds,
};
