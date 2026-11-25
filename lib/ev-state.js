'use strict';

const { createHash } = require('node:crypto');
const TrafficError = require('./errors');
const { validateProfile } = require('./ev-model');

const SOC_MAX_AGE = 24 * 60 * 60 * 1000;
const RESULT_MAX_AGE = 15 * 60 * 1000;

function boundManualWeather(config, now = Date.now()) {
  const { weather } = config;
  if (config.weatherMode !== 'manual' || !weather || !Object.values(weather).some((value) => value !== undefined)) return config;
  if (weather.validFrom && weather.validUntil) return config;
  if (weather.validFrom || weather.validUntil) throw new TrafficError('INVALID_EV_WEATHER');
  const departure = config.departAt === 'now' ? now : Date.parse(config.departAt);
  if (!Number.isFinite(departure)) throw new TrafficError('INVALID_EV_DEPARTURE');
  return {
    ...config,
    weather: {
      ...weather,
      validFrom: new Date(departure).toISOString(),
      validUntil: new Date(departure + 3 * 60 * 60 * 1000).toISOString(),
    },
  };
}

// Independent devices may construct equivalent nested options in different orders.
function fingerprint(...parts) {
  const serialized = JSON.stringify(parts, (key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((name) => [name, value[name]]));
  });
  return createHash('sha256').update(serialized).digest('hex');
}

class EvProfiles {
  constructor(settings, onChange, now = Date.now) {
    this.settings = settings;
    this.onChange = onChange;
    this.now = now;
  }

  list() {
    const profiles = this.settings.get('ev_profiles') ?? [];
    if (!Array.isArray(profiles)) throw new TrafficError('INVALID_EV_PROFILES');
    return structuredClone(profiles);
  }

  get(id) {
    const profile = this.list().find((item) => item.id === id);
    if (!profile) throw new TrafficError('EV_PROFILE_MISSING');
    return profile;
  }

  save(input, { confirmSoc = false, external = false } = {}) {
    const profiles = this.list();
    const index = profiles.findIndex((item) => item.id === input.id);
    const old = profiles[index];
    if (typeof input.id !== 'string' || !input.id || input.id.length > 100) throw new TrafficError('INVALID_EV_PROFILE_ID');
    if (old && input.revision != null && input.revision !== old.revision) throw new TrafficError('EV_PROFILE_CHANGED');
    const normalized = validateProfile(input);
    const updated = !old || confirmSoc || external || old.currentSoc !== normalized.currentSoc;
    const source = external ? 'external' : 'manual';
    const profile = {
      ...normalized,
      id: input.id,
      socUpdatedAt: updated ? new Date(this.now()).toISOString() : old.socUpdatedAt,
      socSource: updated ? source : old.socSource,
      revision: old?.revision || 0,
    };
    if (old && fingerprint(profile) === fingerprint(old)) return old;
    profile.revision += 1;
    if (old) profiles[index] = profile;
    else profiles.push(profile);
    this.settings.set('ev_profiles', profiles);
    this.onChange(profile.id);
    return profile;
  }
}

module.exports = {
  EvProfiles, fingerprint, boundManualWeather, SOC_MAX_AGE, RESULT_MAX_AGE,
};
