'use strict';

const Homey = require('homey');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { catalog, tags } = require('../../lib/language');
const { coordinates } = require('../../lib/locations');
const { validateConfig } = require('../../lib/ev-model');
const { boundManualWeather } = require('../../lib/ev-state');
const TrafficError = require('../../lib/errors');

const waypoints = Array.from({ length: 5 }, (_, index) => `waypoint${index + 1}`);
const profileFields = [
  'name', 'manufacturer', 'model', 'capacityKwh', 'currentSoc', 'targetSoc', 'stopSoc', 'maxDcKw',
  'consumptionCurve', 'chargingCurve', 'connectors', 'auxiliaryKw', 'safetyMargin',
  'vehicleWeight', 'accelerationEfficiency', 'decelerationEfficiency', 'uphillEfficiency', 'downhillEfficiency',
  'rainPercentPerMmH', 'headwindPercentPerKmh', 'heatingKwPerDegree', 'heatingReferenceC',
];
const capabilityLabels = {
  status: 'planning_status',
  weather: 'weather_status',
  lastCalculation: 'last_calculation',
  currentSoc: 'current_soc',
  targetSoc: 'target_arrival_soc',
  requiredSoc: 'required_departure_soc',
  arrivalSoc: 'arrival_soc',
  distance: 'distance_km',
  drivingTime: 'driving_time',
  chargingTime: 'charging_time',
  totalTime: 'total_journey_time',
  energy: 'consumption_kwh',
  additionalCharge: 'additional_charge_kwh',
  stops: 'charging_stops',
};

module.exports = class EvJourneyDriver extends Homey.Driver {
  async onPair(session) {
    this.configure(session);
  }

  async onRepair(session, device) {
    this.configure(session, device);
  }

  configure(session, device) {
    const { app } = this.homey;
    const endpoints = ['origin', 'destination', ...waypoints];
    const found = new Map();
    const profilesSeen = new Map();
    const deviceId = device ? null : randomUUID();

    session.setHandler('initialize', async () => {
      const language = app.language();
      // A new device has no settings yet, so pairing follows the app default.
      const distanceUnit = device ? device.distanceUnit() : app.distanceUnit();
      const {
        pair, evPair, widget, errors,
      } = catalog(language);
      const text = {
        ...pair, ...evPair, key: widget.key, quota: widget.quota, network: errors.network,
      };
      const { capabilities } = this.homey.manifest;
      for (const [key, id] of Object.entries(capabilityLabels)) {
        const { title, units: ownUnits, values } = capabilities[`ev_${id}`];
        // Keep the km title; only the unit suffix changes for miles.
        const units = key === 'distance' && distanceUnit === 'mi' ? capabilities.ev_distance_mi.units : ownUnits;
        const label = title[language] || title.en;
        text[key] = units ? `${label} (${units[language] || units.en})` : label;
        for (const choice of values || []) text[`${key}_${choice.id}`] = choice.title[language] || choice.title.en;
      }
      const config = device?.getStoreValue('ev_config');
      const existing = [config?.origin, config?.destination, ...(config?.waypoints || [])];
      existing.forEach((location, index) => {
        if (location) found.set(endpoints[index], [location]);
      });
      const profiles = app.evProfiles.list();
      profiles.forEach((profile) => profilesSeen.set(profile.id, structuredClone(profile)));
      const lastResult = device?.getStoreValue('ev_result');
      const viewResult = lastResult && lastResult.account === app.evAccount
        ? { result: lastResult.result, fresh: profilesSeen.has(config?.profileId) && device.fresh() } : null;
      return {
        language,
        locale: tags[language],
        distanceUnit,
        text,
        repair: !!device,
        name: device?.getName(),
        config,
        profiles,
        waypointLimit: waypoints.length,
        locations: app.locations.saved().map(({ id, label }) => ({ id, label })),
        lastResult: viewResult,
      };
    });

    session.setHandler('search', async ({ endpoint, input } = {}) => {
      if (!endpoints.includes(endpoint)) throw new TrafficError('INVALID_ENDPOINT');
      found.delete(endpoint);
      const locations = await app.locations.candidates(input, { language: app.language() });
      const options = locations.map(({ latitude, longitude, label }) => coordinates(latitude, longitude, label));
      found.set(endpoint, options);
      return options;
    });

    session.setHandler('save_profile', async ({ draft, confirmSoc } = {}) => {
      if (!draft || typeof draft !== 'object') throw new TrafficError('INVALID_EV_PROFILE');
      const original = profilesSeen.get(draft.id);
      const latest = original && app.evProfiles.get(draft.id);
      if (draft.id && !latest) throw new TrafficError('INVALID_EV_PROFILE');
      const profile = latest ? { ...latest } : { id: randomUUID() };
      for (const key of profileFields) {
        if (key === 'currentSoc' && latest && confirmSoc !== true) continue;
        if (!latest || key === 'currentSoc' || !isDeepStrictEqual(draft[key], original[key])) profile[key] = draft[key];
      }
      const saved = app.evProfiles.save(profile, { confirmSoc: !latest || confirmSoc === true });
      profilesSeen.set(saved.id, structuredClone(saved));
      return saved;
    });

    const selected = (endpoint, index) => {
      const location = Number.isInteger(index) && found.get(endpoint)?.[index];
      if (!location) throw new TrafficError('CONFIRM_LOCATIONS');
      return location;
    };
    const journey = ({ selections, options } = {}) => {
      const profile = options?.profileId && app.evProfiles.get(options.profileId);
      if (!profile) throw new TrafficError('INVALID_EV_PROFILE');
      if (!Array.isArray(selections?.waypoints) || selections.waypoints.length > waypoints.length) throw new TrafficError('CONFIRM_LOCATIONS');
      if (new Set(selections.waypoints.map((point) => point?.endpoint)).size !== selections.waypoints.length) throw new TrafficError('INVALID_ENDPOINT');
      const previous = device?.getStoreValue('ev_config');
      const config = validateConfig(boundManualWeather({
        ...options,
        departAt: options.departAt ?? 'now',
        origin: selected('origin', selections.origin),
        destination: selected('destination', selections.destination),
        waypoints: selections.waypoints.map(({ endpoint, index }) => {
          if (!waypoints.includes(endpoint)) throw new TrafficError('INVALID_ENDPOINT');
          return selected(endpoint, index);
        }),
        weather: options.weatherMode === 'external' && previous?.weatherMode === 'external' ? previous.weather : options.weather,
      }), profile);
      if (config.departAt !== 'now' && Date.parse(config.departAt) <= Date.now()) throw new TrafficError('INVALID_EV_DEPARTURE');
      return { config, profile };
    };

    session.setHandler('test', async (input) => {
      const { config, profile } = journey(input);
      const preview = { ...await app.evCalculate(config, profile) };
      delete preview._map;
      return preview;
    });

    session.setHandler('save', async (input) => {
      const { config } = journey(input);
      if (device) {
        await device.replaceConfig(config);
        return { repaired: true };
      }
      const name = typeof input.name === 'string' && input.name.trim();
      if (!name) throw new TrafficError('INVALID_EV_NAME');
      return { name: name.slice(0, 80), data: { id: deviceId }, store: { ev_config: config } };
    });
  }
};
