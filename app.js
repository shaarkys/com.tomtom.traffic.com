'use strict';

const Homey = require('homey');
const { language } = require('./lib/language');
const { RequestManager, CAPS } = require('./lib/request-manager');
const TomTomClient = require('./lib/tomtom-client');
const { Locations } = require('./lib/locations');
const { Routes } = require('./lib/routes');
const registerFlows = require('./lib/flow');
const { forecast } = require('./lib/schedule');
const TrafficError = require('./lib/errors');
const { EvPlanner } = require('./lib/ev-planner');
const EvCalculations = require('./lib/ev-cache');
const { EvProfiles, fingerprint } = require('./lib/ev-state');
const { registerEvFlows } = require('./lib/ev-flow');
const { resolveDistanceUnit } = require('./lib/units');

module.exports = class TrafficApp extends Homey.App {

  /**
   * onInit is called when the app is initialized.
   */
  async onInit() {
    this.routeDevices = new Set();
    this.usageDevices = new Set();
    this.evDevices = new Set();
    this.evProfiles = new EvProfiles(this.homey.settings, (id) => {
      for (const device of this.evDevices) {
        if (device.config?.profileId === id) device.inputsChanged().catch(() => this.error('EV profile update failed'));
      }
    });
    this.startServices();
    registerFlows(this);
    registerEvFlows(this);
    this.settingsListener = (key) => {
      if (key === 'api_key') {
        this.startServices();
        for (const device of this.routeDevices) device.invalidate().catch(() => this.error('Could not clear route after key change'));
        for (const device of this.evDevices) device.inputsChanged().catch(() => this.error('Could not clear EV result after key change'));
        this.log('API client replaced after key change');
      }
      if (key === 'distance_units') this.distanceUnitsChanged();
    };
    this.homey.settings.on('set', this.settingsListener);
    this.homey.settings.on('unset', this.settingsListener);
    this.scheduleTick();
    this.log('Traffic services initialized; Insights enabled for travel time and delay');
  }

  startServices() {
    this.requests?.close();
    this.requests = new RequestManager({ settings: this.homey.settings, timers: this.homey });
    const getKey = () => this.homey.settings.get('api_key');
    const diagnostic = (event, data) => {
      if (this.homey.settings.get('diagnostics_enabled')) this.log(event, data);
    };
    this.client = new TomTomClient(this.requests, getKey, globalThis.fetch, diagnostic);
    this.locations = new Locations(this.client, this.homey);
    this.routes = new Routes(this.client);
    this.evAccount = fingerprint('ev-account', getKey() || '');
    this.evCalculations = new EvCalculations(new EvPlanner(this.requests, getKey, globalThis.fetch, diagnostic));
  }

  async evCalculate(config, profile) {
    const service = this.evCalculations;
    const result = await service.calculate(config, profile);
    if (service !== this.evCalculations || this.stopped) throw new TrafficError('EV_INPUT_CHANGED');
    return result;
  }

  language() {
    const preference = this.homey.settings.get('summary_language');
    return language(['cs', 'en'].includes(preference) ? preference : this.homey.i18n.getLanguage());
  }

  /**
   * The effective distance unit ('km' or 'mi'). Pass the device's raw
   * `distance_unit` setting; omit it for cards that are not tied to a device.
   */
  distanceUnit(deviceSetting) {
    const read = (getter) => {
      try {
        return getter();
      } catch {
        return undefined;
      }
    };
    return resolveDistanceUnit({
      device: deviceSetting,
      app: this.homey.settings.get('distance_units'),
      timezone: read(() => this.homey.clock.getTimezone()),
      units: read(() => this.homey.i18n.getUnits()),
    });
  }

  distanceUnitsChanged() {
    this.log('Distance units setting changed; app default is now', this.distanceUnit());
    for (const device of [...this.routeDevices, ...this.evDevices]) {
      device.distanceUnitChanged().catch((error) => this.error('Could not apply distance unit', error?.message || error));
    }
  }

  scheduleTick() {
    this.tickTimer = this.homey.setTimeout(() => {
      Promise.allSettled([
        ...[...this.routeDevices].map((device) => device.tick()),
        ...[...this.usageDevices].map((device) => device.refresh()),
      ]).then((results) => {
        results.filter((result) => result.status === 'rejected').forEach(() => this.error('Device scheduler task failed'));
        if (!this.stopped) this.scheduleTick();
      }).catch(() => this.error('Scheduler failed'));
    }, 30000);
  }

  checkSchedule(changed, settings) {
    const totals = { routing: 0, incidents: 0 };
    for (const device of this.routeDevices) {
      const count = forecast(device === changed ? settings : device.getSettings());
      totals.routing += count.routing;
      totals.incidents += count.incidents;
    }
    const caps = this.homey.settings.get('request_caps') || CAPS;
    if (totals.routing > (caps.routing ?? CAPS.routing) * 0.9 || totals.incidents > (caps.incidents ?? CAPS.incidents) * 0.9) throw new TrafficError('SCHEDULE_EXCEEDS_BACKGROUND_BUDGET');
    return totals;
  }

  async onUninit() {
    this.stopped = true;
    this.homey.clearTimeout(this.tickTimer);
    this.homey.settings.removeListener('set', this.settingsListener);
    this.homey.settings.removeListener('unset', this.settingsListener);
    this.requests.close();
    this.routeDevices.clear();
    this.usageDevices.clear();
    this.evDevices.clear();
  }

};
