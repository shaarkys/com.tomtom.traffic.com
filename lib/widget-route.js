'use strict';

const { catalog } = require('./language');
const TrafficError = require('./errors');

function routeDevice(homey, id) {
  if (typeof id !== 'string' || !id || id.length > 128) throw new TrafficError('ROUTE_DEVICE_NOT_FOUND');
  try {
    // Widget selection uses Homey's device UUID, not our pairing data.id.
    const device = homey.drivers.getDriver('route').getDeviceById(id);
    if (!device || device.deleted) throw new Error('Deleted');
    return device;
  } catch {
    throw new TrafficError('ROUTE_DEVICE_NOT_FOUND');
  }
}

function snapshot(device, homey) {
  const data = device.snapshot;
  const numeric = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
  const travel = numeric(data?.travelSeconds);
  const delay = numeric(data?.trafficDelaySeconds);
  const fresh = Boolean(data && device.fresh());
  const incidents = Array.isArray(data?.incidents) ? data.incidents : [];
  const incidentDetailsPartial = Boolean(data && (!data.incidentComplete || data.incidentIdentityComplete === false
    || ['partial', 'unavailable', 'stale'].includes(data.detailsStatus)
    || incidents.some((event) => event.category === 'unknown' || event.severity === 'unknown')));
  const partial = travel === null || delay === null || numeric(data?.distanceMeters) === null || incidentDetailsPartial;
  const image = device.routeImage;
  const mapReady = Boolean(device.mapEnabled && image?.buffer && image.revision && image.revision === (data?.mapRevision ?? data?.geometryRevision));
  let status = partial ? 'partial' : 'fresh';
  if (!fresh) status = 'stale';
  if (!data) status = 'waiting';
  let mapState = data ? 'unavailable' : 'waiting';
  if (image?.pending) mapState = 'loading';
  if (mapReady) mapState = 'ready';
  if (!device.mapEnabled) mapState = 'disabled';
  const language = homey.app.language();
  const explicit = ['en', 'cs'].includes(homey.settings.get('summary_language'));
  return {
    name: device.getName(),
    language,
    ...(explicit ? { words: catalog(language).widget } : {}),
    timeZone: homey.clock.getTimezone(),
    origin: typeof data?.origin === 'string' ? data.origin.slice(0, 200) : '',
    destination: typeof data?.destination === 'string' ? data.destination.slice(0, 200) : '',
    observedAt: numeric(data?.observedAt),
    fresh,
    monitoring: Boolean(device.getSetting('monitoring_enabled')),
    status,
    travelSeconds: travel,
    delaySeconds: delay,
    // Arithmetic comparison only; never describe this as a personal/historical average.
    withoutDelaySeconds: travel !== null && delay !== null && travel >= delay ? travel - delay : null,
    distanceMeters: numeric(data?.distanceMeters),
    distanceUnit: device.distanceUnit(),
    arrivalAt: fresh && Number.isFinite(Date.parse(data?.arrivalAt)) ? data.arrivalAt : null,
    incidentCount: data?.incidentComplete ? incidents.length : null,
    incidentDetailsPartial,
    incidents: incidents.slice(0, 3).map((event) => ({
      category: event.category,
      severity: event.severity,
      description: typeof event.description === 'string' ? event.description.slice(0, 240) : '',
    })),
    map: {
      revision: mapReady ? image.revision : null,
      state: mapState,
    },
  };
}

module.exports = {
  async getRoute({ homey, params }) {
    return snapshot(routeDevice(homey, params.id), homey);
  },
  async getMap({ homey, params, query }) {
    const device = routeDevice(homey, params.id);
    const image = device.routeImage;
    // Never trigger generation here, and never return an obsolete route image.
    if (!device.mapEnabled || !image?.buffer || image.revision !== (device.snapshot?.mapRevision ?? device.snapshot?.geometryRevision)
      || !image.revision || image.revision !== query?.revision || image.buffer.length > 2 * 1024 * 1024) return { revision: null, image: null };
    return { revision: image.revision, image: `data:image/png;base64,${image.buffer.toString('base64')}` };
  },
  async refreshRoute({ homey, params }) {
    const device = routeDevice(homey, params.id);
    try {
      await device.refresh(false);
    } catch (error) {
      throw new TrafficError(error instanceof TrafficError ? error.code : 'ROUTE_REFRESH_FAILED');
    }
    return snapshot(device, homey);
  },
  snapshot,
};
