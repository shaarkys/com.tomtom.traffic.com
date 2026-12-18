'use strict';

const Homey = require('homey');
const IncidentEvents = require('../../lib/events');
const Thresholds = require('../../lib/thresholds');
const { validate, active, localSlot } = require('../../lib/schedule');
const { summary, routeTokens } = require('../../lib/summary');
const TrafficError = require('../../lib/errors');
const { catalog } = require('../../lib/language');
const preferences = require('../../lib/preferences');
const RouteImage = require('../../lib/route-image');
const { metersToMiles } = require('../../lib/units');

module.exports = class RouteDevice extends Homey.Device {
  async onInit() {
    this.deleted = false;
    // Keep the legacy meter capability/history intact; add a distinct kilometer series.
    if (!this.hasCapability('measure_distance_km')) await this.addCapability('measure_distance_km');
    await this.ensureDistanceCapability(this.distanceUnit());
    // Units/decimals come from the capability definition. Reading optional device
    // overrides here can throw on Homey even when the capability is present.
    if (!this.hasCapability('button.refresh')) {
      this.log('Adding route refresh button');
      await this.addCapability('button.refresh');
      this.log('Route refresh button added');
    }
    this.registerCapabilityListener('button.refresh', async () => {
      try {
        if (this.deleted) throw new TrafficError('STOPPED');
        await this.refresh(false);
      } catch (error) {
        throw TrafficError.forUser(this.homey, error);
      }
    });
    this.resetState();
    this.homey.app.routeDevices.add(this);
    await this.setCapabilityValue('traffic_data_status', 'initializing');
    await this.setWarning(catalog(this.homey.app.language()).device.waiting);
    this.routeImage = new RouteImage(this);
    this.mapEnabled = this.getSetting('route_map_enabled') !== false;
    if (!this.mapEnabled) this.routeImage.message = 'ROUTE MAP DISABLED';
    await this.routeImage.init().catch(() => this.error('Could not register route map image'));
  }

  distanceUnit(setting = this.getSetting('distance_unit')) {
    return this.homey.app.distanceUnit(setting);
  }

  // Miles get their own capability and Insights series. It is added once and never
  // removed automatically, so km history and existing Flows stay intact.
  async ensureDistanceCapability(unit) {
    if (unit !== 'mi' || this.hasCapability('measure_distance_mi')) return;
    try {
      this.log('Adding miles distance capability');
      await this.addCapability('measure_distance_mi');
      this.log('Miles distance capability added');
    } catch (error) {
      this.error('Could not add miles distance capability', error?.message || error);
    }
  }

  async applyDistanceUnit(unit, style = this.getSetting('summary_style')) {
    this.log('Route distance unit', unit);
    await this.ensureDistanceCapability(unit);
    // An in-flight update may still write the previous unit; rewrite after it.
    if (this.pending) await this.pending.catch(() => {});
    const { generation } = this;
    const current = () => !this.deleted && generation === this.generation && this.snapshot && !this.failed;
    if (!current()) return;
    const result = this.snapshot;
    if (this.hasCapability('measure_distance_mi') && result.distanceMeters !== null) {
      await this.setCapabilityValue('measure_distance_mi', metersToMiles(result.distanceMeters));
    }
    if (!current() || result !== this.snapshot) return;
    await this.setCapabilityValue('traffic_summary', summary(result, this.homey.app.language(), style, unit));
  }

  distanceUnitChanged() {
    return this.applyDistanceUnit(this.distanceUnit());
  }

  resetState() {
    this.generation = (this.generation || 0) + 1;
    this.snapshot = null;
    this.failed = false;
    this.events = new IncidentEvents();
    this.thresholds = new Thresholds();
    this.nextDue = Date.now() + Math.random() * 30000;
    this.nextDetails = 0;
    this.slots = new Set();
    this.services = {};
    this.detailsSnapshot = null;
  }

  fresh(service = 'routing', maxAge = Infinity) {
    const s = this.getSettings();
    if (!this.snapshot || this.failed) return false;
    const age = Math.min(maxAge * 60000, Math.max(120000, 2 * s.routing_interval_minutes * 60000));
    if (Date.now() - this.snapshot.observedAt > age) return false;
    if (service === 'incidents') return this.snapshot.incidentComplete;
    if (service === 'details') {
      return this.snapshot.detailsStatus === 'fresh'
      && Date.now() - this.snapshot.detailsObservedAt <= Math.min(maxAge * 60000, s.details_interval_minutes * 120000);
    }
    return true;
  }

  async status(value) {
    const previous = this.getCapabilityValue('traffic_data_status');
    if (previous === value) return;
    await this.setCapabilityValue('traffic_data_status', value);
    this.log('Route state', previous, '->', value);
    await this.serviceStatus('routing', value);
  }

  async serviceStatus(service, value) {
    const previous = this.services[service] || 'initializing';
    if (previous === value) return;
    this.services[service] = value;
    const tokens = {
      service,
      previous_status: previous || 'initializing',
      status: value,
      reason: value,
      last_success_at: this.snapshot ? new Date(this.snapshot.observedAt).toISOString() : '',
      data_age_seconds: this.snapshot ? (Date.now() - this.snapshot.observedAt) / 1000 : -1,
    };
    await this.homey.flow.getDeviceTriggerCard('route_status_changed').trigger(this, tokens, tokens);
  }

  async tick() {
    if (this.deleted) return;
    const settings = this.getSettings();
    for (const service of ['incidents', 'details']) {
      if (this.services[service] === 'fresh' && !this.fresh(service)) await this.serviceStatus(service, 'stale');
    }
    if (!active(settings, new Date(), this.homey.clock.getTimezone())) {
      await this.status('paused');
      return;
    }
    if (Date.now() >= this.nextDue && !this.pending) {
      this.nextDue = Date.now() + settings.routing_interval_minutes * 60000;
      const slot = localSlot(new Date(), this.homey.clock.getTimezone(), settings.routing_interval_minutes);
      if (this.slots.has(slot)) return;
      this.slots.add(slot);
      while (this.slots.size > 600) this.slots.delete(this.slots.values().next().value);
      await this.refresh(true).catch((error) => this.error('Scheduled route update failed', error.code || 'UPDATE_FAILED'));
    } else if (this.snapshot && !this.fresh()) await this.status('stale');
  }

  refresh(background = false) {
    if (this.pending) return this.pending;
    const job = this.update(background);
    this.pending = job;
    job.finally(() => {
      if (this.pending === job) this.pending = null;
    }).catch(() => {});
    return job;
  }

  async getIncidentSnapshot() {
    const hit = this.fresh('incidents');
    const debug = this.homey.settings?.get('diagnostics_enabled');
    if (debug) {
      this.log('Incident Flow', {
        cache: hit ? 'hit' : 'miss', fresh: hit, request: !hit, pending: Boolean(this.pending),
      });
    }
    try {
      if (!hit) await this.refresh(false);
      if (!this.fresh('incidents')) throw new TrafficError('INCOMPLETE_INCIDENT_RESULT');
      if (debug) {
        this.log('Incident Flow result', {
          complete: this.snapshot.incidentComplete,
          count: this.snapshot.incidents.length,
          unknownSeverity: this.snapshot.incidents.filter((i) => i.severity === 'unknown').length,
          details: this.snapshot.detailsStatus,
          recovered: !hit,
        });
      }
      return this.snapshot;
    } catch (error) {
      this.error('Incident Flow failed', { origin: 'incident_action', code: error.code || 'UPDATE_FAILED' });
      throw error;
    }
  }

  async update(background) {
    const { generation } = this;
    const settings = this.getSettings();
    const config = this.getStoreValue('route_config');
    try {
      if (!config?.origin || !config?.destination) throw new TrafficError('ROUTE_CONFIGURATION_REQUIRED');
      const avoids = [['avoid_tolls', 'tollRoads'], ['avoid_motorways', 'motorways'], ['avoid_ferries', 'ferries']].filter(([key]) => settings[key]).map(([, value]) => value);
      const details = settings.details_enabled && Date.now() >= this.nextDetails;
      const result = await this.homey.app.routes.calculate(config.origin, config.destination, avoids, {
        background, details, language: this.homey.app.language(), force: true, preferences: settings,
      });
      if (this.deleted || generation !== this.generation) throw new TrafficError('ROUTE_CHANGED');
      if (result.detailsObservedAt) this.detailsSnapshot = structuredClone(result);
      else if (settings.details_enabled && this.detailsSnapshot) {
        const old = this.detailsSnapshot;
        const age = Date.now() - old.detailsObservedAt;
        if (age <= settings.details_interval_minutes * 120000) {
          for (const incident of result.incidents) {
            const previous = old.incidents.find((i) => i.id && i.id === incident.id);
            if (previous) incident.description = previous.description;
          }
          result.detailsObservedAt = old.detailsObservedAt;
          if (!details) result.detailsStatus = result.incidents.every((i) => i.description) ? 'fresh' : 'partial';
        } else if (!details) result.detailsStatus = 'stale';
      }
      this.snapshot = result;
      this.failed = false;
      if (details) this.nextDetails = Date.now() + settings.details_interval_minutes * 60000;
      // Read after the network wait so a unit change made meanwhile is honoured.
      const unit = this.distanceUnit();
      const values = {
        measure_travel_time: result.travelSeconds === null ? null : result.travelSeconds / 60,
        measure_traffic_delay: result.trafficDelaySeconds === null ? null : result.trafficDelaySeconds / 60,
        measure_distance_km: result.distanceMeters === null ? null : result.distanceMeters / 1000,
        measure_route_incidents: result.incidentComplete ? result.incidents.length : null,
        traffic_summary: summary(result, this.homey.app.language(), settings.summary_style, unit),
        traffic_last_update: new Date(result.observedAt).toISOString(),
      };
      // Existing tags/Insights retain their original meter semantics.
      if (this.hasCapability('measure_distance')) values.measure_distance = result.distanceMeters;
      if (this.hasCapability('measure_distance_mi')) values.measure_distance_mi = metersToMiles(result.distanceMeters);
      for (const [id, value] of Object.entries(values)) if (value !== null) await this.setCapabilityValue(id, value);
      if (this.deleted || generation !== this.generation) throw new TrafficError('ROUTE_CHANGED');
      await this.setAvailable();
      const complete = result.travelSeconds !== null && result.trafficDelaySeconds !== null && result.distanceMeters !== null;
      await this.status(complete && result.incidentComplete && result.detailsStatus !== 'unavailable' ? 'fresh' : 'partial');
      await this.serviceStatus('incidents', result.incidentComplete ? 'fresh' : 'unavailable');
      await this.serviceStatus('details', result.detailsStatus);
      if (complete) await this.unsetWarning();
      else await this.setWarning(catalog(this.homey.app.language()).device.partial);
      for (const { event, incident } of this.events.observe(result)) {
        if (this.deleted || generation !== this.generation) throw new TrafficError('ROUTE_CHANGED');
        const tokens = {
          incident_id: incident.id,
          incident_type: incident.category,
          incident_severity: incident.severity,
          incident_relevance: event === 'no_longer_relevant' ? 'not_relevant' : incident.relevance,
          incident_event: event,
          incident_summary: incident.description || catalog(this.homey.app.language()).widget.categories[incident.category],
          route_name: this.getName(),
          observed_at: new Date(result.observedAt).toISOString(),
        };
        await this.homey.flow.getDeviceTriggerCard('route_incident_event').trigger(this, tokens, tokens);
      }
      if (complete && result.arrivalAt) {
        if (this.deleted || generation !== this.generation) throw new TrafficError('ROUTE_CHANGED');
        const tokens = routeTokens(result, this.homey.app.language(), settings.summary_style, { unit });
        await this.homey.flow.getDeviceTriggerCard('route_updated').trigger(this, tokens);
        const card = this.homey.flow.getDeviceTriggerCard('route_value_crossed');
        const args = await card.getArgumentValues(this);
        const unique = new Map(args.map((a) => [JSON.stringify([a.metric, a.direction, a.threshold]), a]));
        const valid = new Set(unique.keys());
        for (const key of this.thresholds.states.keys()) if (!valid.has(key)) this.thresholds.states.delete(key);
        for (const a of unique.values()) {
          const value = (a.metric === 'delay' ? result.trafficDelaySeconds : result.travelSeconds) / 60;
          const crossing = this.thresholds.observe(a, value, result.observedAt);
          if (crossing) {
            await card.trigger(this, {
              ...tokens, metric: a.metric, direction: a.direction, threshold: a.threshold, previous_value: crossing.previous, current_value: value,
            }, a);
          }
        }
      }
      if (this.mapEnabled) this.routeImage?.update(result, background).catch(() => this.error('Route map update failed'));
      return result;
    } catch (error) {
      if (!this.deleted && generation === this.generation) {
        this.failed = true;
        let state = this.snapshot ? 'stale' : 'unavailable';
        if (/QUOTA|BUDGET|RATE/.test(error.code)) state = 'quota_limited';
        await this.status(state);
        await this.setWarning(catalog(this.homey.app.language()).widget.failed);
        await this.setCapabilityValue('traffic_summary', catalog(this.homey.app.language()).widget.failed);
      }
      throw error;
    }
  }

  async onSettings({ newSettings, changedKeys }) {
    try {
      validate(newSettings);
      preferences(newSettings);
      this.homey.app.checkSchedule(this, newSettings);
    } catch (error) {
      throw TrafficError.forUser(this.homey, error);
    }
    if (changedKeys.includes('route_map_enabled')) {
      this.mapEnabled = newSettings.route_map_enabled !== false;
      await this.routeImage?.reset(newSettings.route_map_enabled ? 'WAITING FOR ROUTE' : 'ROUTE MAP DISABLED');
    }
    if (changedKeys.some((key) => key.startsWith('avoid_') || ['route_type', 'vehicle_engine', 'alternative_routes'].includes(key))) {
      await this.invalidate();
    }
    // newSettings is not committed yet, so resolve from the submitted value.
    // Not awaited: it may wait for an in-flight update, and must not delay saving settings.
    if (changedKeys.includes('distance_unit')) {
      this.distanceJob = this.applyDistanceUnit(this.distanceUnit(newSettings.distance_unit), newSettings.summary_style)
        .catch((error) => this.error('Could not apply distance unit', error?.message || error));
    }
    this.nextDue = Date.now() + 1000;
  }

  async clearValues() {
    for (const id of ['measure_travel_time', 'measure_traffic_delay', 'measure_distance', 'measure_distance_km', 'measure_distance_mi', 'measure_route_incidents']) {
      if (this.hasCapability(id)) await this.setCapabilityValue(id, null);
    }
    await this.setCapabilityValue('traffic_last_update', '');
    await this.setCapabilityValue('traffic_summary', catalog(this.homey.app.language()).device.waiting);
    await this.status('initializing');
  }

  async replaceRoute(config) {
    await this.setStoreValue('route_config', config);
    await this.invalidate();
  }

  async invalidate() {
    this.resetState();
    await this.routeImage?.reset();
    // Old writes must finish before the edited route's values are cleared.
    if (this.pending) await this.pending.catch(() => {});
    await this.clearValues();
  }

  async onUninit() {
    this.deleted = true; this.generation += 1; this.homey.app.routeDevices.delete(this);
    await this.routeImage?.close();
  }

  async onDeleted() {
    await this.onUninit();
  }
};
