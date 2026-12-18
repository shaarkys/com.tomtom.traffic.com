'use strict';

const Homey = require('homey');
const TrafficError = require('../../lib/errors');
const RouteImage = require('../../lib/route-image');
const {
  fingerprint, boundManualWeather, SOC_MAX_AGE, RESULT_MAX_AGE,
} = require('../../lib/ev-state');
const { emitEvTransitions, emitEvStatus } = require('../../lib/ev-flow');
const { validateConfig } = require('../../lib/ev-model');
const { kilometersToMiles } = require('../../lib/units');

const outputFields = {
  ev_required_departure_soc: 'required_departure_soc_percent',
  ev_arrival_soc: 'arrival_soc_percent',
  ev_consumption_kwh: 'energy_consumption_kwh',
  ev_distance_km: 'distance_km',
  ev_driving_time: 'driving_time_minutes',
  ev_charging_time: 'charging_time_minutes',
  ev_total_journey_time: 'total_time_minutes',
  ev_charging_stops: 'charging_stops_count',
  ev_additional_charge_kwh: 'additional_charge_kwh',
  ev_weather_status: 'weather_status',
  ev_stops_summary: 'charging_stop_summary',
};

module.exports = class EvJourneyDevice extends Homey.Device {
  async onInit() {
    this.stopped = false;
    this.generation = (this.generation || 0) + 1;
    this.job = null;
    this.writes = Promise.resolve();
    this.config = this.getStoreValue('ev_config');
    this.snapshot = this.getStoreValue('ev_result');
    this.status = this.getCapabilityValue('ev_planning_status');
    this.evMapSnapshot = null;
    this.mapEnabled = this.getSetting('route_map_enabled') !== false;
    this.routeImage = new RouteImage(this, (revision) => this.mapEnabled && this.evMapSnapshot?.mapRevision === revision && this.fresh());
    if (!this.mapEnabled) this.routeImage.message = 'ROUTE MAP DISABLED';
    this.homey.app.evDevices.add(this);
    await this.routeImage.init().catch(() => this.error('Could not register EV map image'));
    if (this.stopped) return;
    this.registerCapabilityListener('button.refresh', async () => {
      try {
        await this.calculate();
      } catch (error) {
        throw TrafficError.forUser(this.homey, error);
      }
    });
    await this.ensureDistanceCapability(this.distanceUnit());
    await this.serialize(() => this.showInputs(false));
  }

  distanceUnit(setting = this.getSetting('distance_unit')) {
    return this.homey.app.distanceUnit(setting);
  }

  // Miles get their own capability and Insights series. It is added once and never
  // removed automatically, so km history and existing Flows stay intact.
  async ensureDistanceCapability(unit) {
    if (unit !== 'mi' || this.stopped || this.hasCapability('ev_distance_mi')) return;
    try {
      this.log('Adding miles distance capability');
      await this.addCapability('ev_distance_mi');
      this.log('Miles distance capability added');
    } catch (error) {
      this.error('Could not add miles distance capability', error?.message || error);
    }
  }

  async applyDistanceUnit(unit) {
    this.log('EV distance unit', unit);
    await this.ensureDistanceCapability(unit);
    // Rewrites the current values without emitting Flow transitions.
    await this.serialize(() => this.showInputs(false));
  }

  distanceUnitChanged() {
    return this.applyDistanceUnit(this.distanceUnit());
  }

  serialize(operation) {
    const job = this.writes.then(() => {
      if (this.stopped) throw new TrafficError('STOPPED');
      return operation();
    });
    this.writes = job.catch(() => {});
    return job;
  }

  profile() {
    return this.homey.app.evProfiles.get(this.config.profileId);
  }

  socStale(profile) {
    return profile.socSource === 'external' && !(Date.now() < Date.parse(profile.socUpdatedAt) + SOC_MAX_AGE);
  }

  validUntil(record) {
    let expiry = Date.parse(record.result.calculated_at) + RESULT_MAX_AGE;
    if (this.config.departAt !== 'now') expiry = Math.min(expiry, Date.parse(this.config.departAt));
    else if (record.result.weather_valid_until) expiry = Math.min(expiry, Date.parse(record.result.weather_valid_until));
    else if (this.config.weatherMode !== 'none' && Date.parse(this.config.weather?.validFrom) > Date.parse(record.result.calculated_at)) {
      expiry = Math.min(expiry, Date.parse(this.config.weather.validFrom));
    }
    return expiry;
  }

  matches(profile) {
    return this.snapshot?.account === this.homey.app.evAccount
      && this.snapshot.key === fingerprint(this.config, profile);
  }

  fresh() {
    if (this.stopped || !this.snapshot || this.status !== this.snapshot.result.calculation_status) return false;
    const profile = this.profile();
    return this.matches(profile) && !this.socStale(profile) && Date.now() < this.validUntil(this.snapshot);
  }

  lastResult() {
    if (!this.snapshot || this.snapshot.account !== this.homey.app.evAccount) throw new TrafficError('EV_RESULT_MISSING');
    return { ...this.snapshot.result, data_fresh: this.fresh() };
  }

  async write(id, value) {
    if (!this.stopped && this.getCapabilityValue(id) !== value) await this.setCapabilityValue(id, value);
  }

  async setStatus(next, notify) {
    const previous = this.status;
    await this.write('ev_planning_status', next);
    this.status = next;
    if (notify && previous && previous !== next && !this.stopped) {
      await emitEvStatus(this, previous, next).catch(() => this.error('EV status trigger failed'));
    }
  }

  scheduleExpiry(profile) {
    if (this.expiryTimer) this.homey.clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    const now = Date.now();
    const deadlines = [];
    if (profile.socSource === 'external') deadlines.push(Date.parse(profile.socUpdatedAt) + SOC_MAX_AGE);
    if (this.snapshot) deadlines.push(this.validUntil(this.snapshot));
    const deadline = Math.min(...deadlines.filter((time) => time > now));
    if (Number.isFinite(deadline) && !this.stopped) {
      this.expiryTimer = this.homey.setTimeout(() => {
        this.serialize(() => this.showInputs()).catch(() => this.error('EV freshness update failed'));
      }, deadline - now);
    }
  }

  async showResult(result) {
    for (const [id, key] of Object.entries(outputFields)) await this.write(id, result?.[key] ?? null);
    const rate = result?.distance_km > 0 && Number.isFinite(result.energy_consumption_kwh)
      ? (result.energy_consumption_kwh * 100) / result.distance_km : null;
    await this.write('ev_consumption_kwh_100km', rate);
    if (this.hasCapability('ev_distance_mi')) await this.write('ev_distance_mi', kilometersToMiles(result?.distance_km));
  }

  resetMap(message) {
    const image = this.routeImage;
    if (image && (image.message !== message || image.buffer || image.wanted)) {
      image.reset(message).catch(() => this.error('Could not update EV map image'));
    }
  }

  showMap() {
    if (!this.mapEnabled) {
      this.resetMap('ROUTE MAP DISABLED');
    } else if (!this.fresh()) {
      this.resetMap('WAITING FOR ROUTE');
    } else if (this.evMapSnapshot) {
      this.routeImage?.update(this.evMapSnapshot).catch(() => this.error('Could not update EV map image'));
    } else {
      this.resetMap('ROUTE MAP UNAVAILABLE');
    }
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('route_map_enabled')) {
      this.mapEnabled = newSettings.route_map_enabled !== false;
      this.showMap();
    }
    // newSettings is not committed yet, so resolve from the submitted value.
    if (changedKeys.includes('distance_unit')) {
      await this.applyDistanceUnit(this.distanceUnit(newSettings.distance_unit))
        .catch((error) => this.error('Could not apply distance unit', error?.message || error));
    }
  }

  async showInputs(notify = true, edited = false) {
    const profile = this.profile();
    const stale = this.socStale(profile);
    if (this.snapshot && this.snapshot.account !== this.homey.app.evAccount) {
      this.snapshot = null;
      await this.unsetStoreValue('ev_result');
    }
    await this.write('ev_current_soc', profile.currentSoc);
    await this.write('ev_target_arrival_soc', this.config.targetSoc ?? profile.targetSoc);
    await this.write('ev_soc_updated', profile.socUpdatedAt);
    await this.write('ev_soc_status', stale ? 'stale' : profile.socSource);
    await this.write('ev_last_calculation', this.snapshot?.result.calculated_at ?? null);
    const failed = this.status === 'error' && !edited;
    const usable = this.matches(profile) && !stale && Date.now() < this.validUntil(this.snapshot) && !failed;
    if (!usable) {
      this.evMapSnapshot = null;
      this.resetMap(this.mapEnabled ? 'WAITING FOR ROUTE' : 'ROUTE MAP DISABLED');
    }
    await this.showResult(usable ? this.snapshot.result : null);
    let next = 'pending';
    if (usable) next = this.snapshot.result.calculation_status;
    else if (failed) next = 'error';
    else if (stale || this.snapshot) next = 'stale';
    await this.setStatus(next, notify);
    if (edited) await this.unsetWarning();
    this.scheduleExpiry(profile);
  }

  inputsChanged() {
    this.generation += 1;
    return this.serialize(() => this.showInputs(true, true));
  }

  replaceConfig(config) {
    return this.updateConfig(config, true);
  }

  updateConfig(patch, replace = false) {
    return this.serialize(async () => {
      const input = replace ? patch : { ...this.config, ...patch };
      const config = validateConfig(boundManualWeather(input), this.homey.app.evProfiles.get(input.profileId));
      if (patch.departAt && config.departAt !== 'now' && Date.parse(config.departAt) <= Date.now()) throw new TrafficError('INVALID_EV_DEPARTURE');
      this.generation += 1;
      await this.setStoreValue('ev_config', config);
      this.config = config;
      await this.showInputs(true, true);
    });
  }

  async setSoc(currentSoc) {
    this.homey.app.evProfiles.save({ ...this.profile(), currentSoc }, { external: true });
    await this.writes;
  }

  async calculate() {
    await this.writes;
    const profile = this.profile();
    if (this.stopped) throw new TrafficError('STOPPED');
    if (this.socStale(profile)) throw new TrafficError('EV_SOC_STALE');
    const { generation } = this;
    if (this.job?.generation === generation) return this.job.promise;
    const job = { generation, promise: this.runCalculation(this.config, profile, generation) };
    this.job = job;
    try {
      return await job.promise;
    } finally {
      if (this.job === job) this.job = null;
    }
  }

  async runCalculation(config, profile, generation) {
    const { app } = this.homey;
    const account = app.evAccount;
    const key = fingerprint(config, profile);
    const current = () => !this.stopped && this.generation === generation && app.evAccount === account && !this.socStale(profile);
    try {
      const { _map: map, ...result } = await app.evCalculate(config, profile);
      return await this.serialize(async () => {
        if (!current()) throw new TrafficError('EV_INPUT_CHANGED');
        const repeated = this.snapshot?.key === key && this.snapshot?.result.calculated_at === result.calculated_at;
        const record = { account, key, result };
        await this.setStoreValue('ev_result', record);
        this.evMapSnapshot = map ?? null;
        this.snapshot = record;
        await this.showResult(result);
        await this.write('ev_last_calculation', result.calculated_at);
        if (!current()) throw new TrafficError('EV_INPUT_CHANGED');
        await this.setStatus(result.calculation_status, true);
        const warnings = [result.automatic_error, result.departure_estimate_error].filter(Boolean);
        if (warnings.length) {
          await this.setWarning(warnings.map((code) => TrafficError.forUser(this.homey, new TrafficError(code)).message).join('\n'));
        } else {
          await this.unsetWarning();
        }
        this.scheduleExpiry(profile);
        this.showMap();
        if (!repeated && current()) {
          const scope = fingerprint(account, config.origin, config.destination, config.waypoints, config.avoid, profile.id, config.strategy);
          await emitEvTransitions(this, result, { scope, isCurrent: current }).catch(() => this.error('EV journey trigger failed'));
        }
        return this.lastResult();
      });
    } catch (error) {
      if (current()) {
        await this.serialize(async () => {
          if (!current()) return;
          this.evMapSnapshot = null;
          this.resetMap(this.mapEnabled ? 'ROUTE MAP UNAVAILABLE' : 'ROUTE MAP DISABLED');
          await this.showResult(null);
          await this.setStatus('error', true);
          const safe = error instanceof TrafficError ? error : new TrafficError('EV_CALCULATION_FAILED');
          await this.setWarning(TrafficError.forUser(this.homey, safe).message);
          this.error('EV calculation failed', safe.code);
        });
      }
      throw error;
    }
  }

  async onUninit() {
    this.stopped = true;
    this.evMapSnapshot = null;
    this.homey.app.evDevices.delete(this);
    if (this.expiryTimer) this.homey.clearTimeout(this.expiryTimer);
    const image = this.routeImage;
    this.routeImage = null;
    await Promise.all([this.writes, image?.close()]);
  }

  async onDeleted() {
    await this.onUninit();
  }
};
