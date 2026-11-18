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

module.exports = class TrafficApp extends Homey.App {

  /**
   * onInit is called when the app is initialized.
   */
  async onInit() {
    this.routeDevices = new Set();
    this.usageDevices = new Set();
    this.startServices();
    registerFlows(this);
    this.settingsListener = (key) => {
      if (key === 'api_key') {
        this.startServices();
        for (const device of this.routeDevices) device.invalidate().catch(() => this.error('Could not clear route after key change'));
        this.log('API client replaced after key change');
      }
    };
    this.homey.settings.on('set', this.settingsListener);
    this.scheduleTick();
    this.log('Traffic services initialized; Insights enabled for travel time and delay');
  }

  startServices() {
    this.requests?.close();
    this.requests = new RequestManager({ settings: this.homey.settings, timers: this.homey });
    this.client = new TomTomClient(this.requests, () => this.homey.settings.get('api_key'), globalThis.fetch, (event, data) => {
      if (this.homey.settings.get('diagnostics_enabled')) this.log(event, data);
    });
    this.locations = new Locations(this.client, this.homey);
    this.routes = new Routes(this.client);
  }

  language() {
    const preference = this.homey.settings.get('summary_language');
    return language(['cs', 'en'].includes(preference) ? preference : this.homey.i18n.getLanguage());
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
    this.requests.close();
    this.routeDevices.clear();
    this.usageDevices.clear();
  }

};
