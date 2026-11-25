'use strict';

const TrafficError = require('./errors');
const { fingerprint, SOC_MAX_AGE } = require('./ev-state');

function weatherValidAt(config, departure) {
  return (!config.weather?.validFrom || Date.parse(config.weather.validFrom) <= departure)
    && (!config.weather?.validUntil || departure < Date.parse(config.weather.validUntil));
}

// Keep concurrent calculations separate from completed entries. Reuse a completed
// response only for the lifetime permitted by every response in the calculation.
class EvCalculations {
  constructor(planner, now = Date.now) {
    this.planner = planner;
    this.now = now;
    this.pending = new Map();
    this.cache = new Map();
  }

  calculate(config, profile) {
    const now = this.now();
    if (profile.socSource === 'external' && !(now < Date.parse(profile.socUpdatedAt) + SOC_MAX_AGE)) throw new TrafficError('EV_SOC_STALE');
    const departure = config.departAt === 'now' ? now : Date.parse(config.departAt);
    if (!Number.isFinite(departure) || departure < now) throw new TrafficError('INVALID_EV_DEPARTURE');
    const valid = weatherValidAt(config, departure);
    const key = fingerprint(config, profile, valid);
    const cached = this.cache.get(key);
    if (cached?.expires > now) return Promise.resolve(cached.result);
    if (this.pending.has(key)) return this.pending.get(key);
    const job = this.planner.calculate(config, profile).then((result) => {
      const completed = this.now();
      if (profile.socSource === 'external' && completed >= Date.parse(profile.socUpdatedAt) + SOC_MAX_AGE) throw new TrafficError('EV_SOC_STALE');
      if (config.departAt === 'now' && valid !== weatherValidAt(config, completed)) throw new TrafficError('EV_INPUT_CHANGED');
      if (config.departAt !== 'now' && departure <= completed) throw new TrafficError('INVALID_EV_DEPARTURE');
      const record = { ...result, profile_name: profile.name, calculated_at: new Date(completed).toISOString() };
      const expires = now + Math.min(60, result.cacheSeconds || 0) * 1000;
      if (expires > completed) {
        if (this.cache.size >= 100) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(key, { result: record, expires });
      }
      return record;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }
}

module.exports = EvCalculations;
